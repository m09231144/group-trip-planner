require('dotenv').config();

const express = require('express');
const path = require('path');
const crypto = require('crypto');
const os = require('os');
const { Pool, types } = require('pg');

types.setTypeParser(1082, value => value);

const app = express();
const PORT = process.env.PORT || 3002;
const NODE_ID = process.env.NODE_ID || os.hostname();

const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: process.env.DATABASE_URL && process.env.DATABASE_URL.includes('neon.tech')
        ? { rejectUnauthorized: false }
        : false
});

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

async function initDatabase() {
    await pool.query(`
        CREATE TABLE IF NOT EXISTS trips (
            id SERIAL PRIMARY KEY,
            destination VARCHAR(200) NOT NULL,
            start_date DATE NOT NULL,
            end_date DATE NOT NULL,
            budget NUMERIC(12, 2),
            group_size INTEGER NOT NULL DEFAULT 2 CHECK (group_size >= 1),
            places TEXT DEFAULT '',
            image_url TEXT DEFAULT '',
            share_code VARCHAR(16) UNIQUE NOT NULL,
            owner_token VARCHAR(128) NOT NULL,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        );

        ALTER TABLE trips ADD COLUMN IF NOT EXISTS group_size INTEGER NOT NULL DEFAULT 2 CHECK (group_size >= 1);
        ALTER TABLE trips ADD COLUMN IF NOT EXISTS image_url TEXT DEFAULT '';

        CREATE TABLE IF NOT EXISTS trip_activities (
            id SERIAL PRIMARY KEY,
            trip_id INTEGER NOT NULL REFERENCES trips(id) ON DELETE CASCADE,
            day_number INTEGER NOT NULL CHECK (day_number >= 1),
            time_slot VARCHAR(50) DEFAULT '',
            title VARCHAR(200) NOT NULL,
            notes TEXT DEFAULT '',
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        );

        CREATE TABLE IF NOT EXISTS trip_expenses (
            id SERIAL PRIMARY KEY,
            trip_id INTEGER NOT NULL REFERENCES trips(id) ON DELETE CASCADE,
            title VARCHAR(200) NOT NULL,
            amount NUMERIC(12, 2) NOT NULL CHECK (amount > 0),
            paid_by VARCHAR(120) NOT NULL,
            split_count INTEGER NOT NULL DEFAULT 1 CHECK (split_count >= 1),
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        );

        CREATE TABLE IF NOT EXISTS trip_suggestions (
            id SERIAL PRIMARY KEY,
            trip_id INTEGER NOT NULL REFERENCES trips(id) ON DELETE CASCADE,
            place_name VARCHAR(200) NOT NULL,
            suggested_by VARCHAR(120) DEFAULT 'Member',
            votes_count INTEGER NOT NULL DEFAULT 0,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        );

        CREATE TABLE IF NOT EXISTS trip_notes (
            id SERIAL PRIMARY KEY,
            trip_id INTEGER NOT NULL REFERENCES trips(id) ON DELETE CASCADE,
            author_name VARCHAR(120) NOT NULL,
            content TEXT NOT NULL,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        );

        CREATE TABLE IF NOT EXISTS trip_checklist (
            id SERIAL PRIMARY KEY,
            trip_id INTEGER NOT NULL REFERENCES trips(id) ON DELETE CASCADE,
            item_name VARCHAR(200) NOT NULL,
            assigned_to VARCHAR(120) DEFAULT '',
            is_done BOOLEAN NOT NULL DEFAULT FALSE,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        );
    `);
}

async function verifyTripAndCode(tripId, shareCode) {
    const code = String(shareCode || '').trim().toUpperCase();
    const res = await pool.query(
        'SELECT id, budget, group_size, share_code FROM trips WHERE id = $1 AND share_code = $2',
        [tripId, code]
    );
    return res.rows[0] || null;
}

app.get('/api/health', async (req, res) => {
    try {
        const dbRes = await pool.query('SELECT NOW() AS db_time');
        res.json({
            status: 'UP',
            node: NODE_ID,
            timestamp: new Date().toISOString(),
            dbTime: dbRes.rows[0].db_time
        });
    } catch (error) {
        console.error(error);
        res.status(503).json({ status: 'DEGRADED', node: NODE_ID, error: 'Database unavailable' });
    }
});

app.get('/api/test-db', async (req, res) => {
    try {
        const result = await pool.query('SELECT NOW()');
        res.json({
            message: 'Database connected successfully',
            time: result.rows[0].now
        });
    } catch (error) {
        console.error(error);
        res.status(500).json({ error: 'Database connection failed' });
    }
});

app.get('/api/trips', async (req, res) => {
    try {
        const result = await pool.query(
            `SELECT id, destination, start_date, end_date,
                    budget, group_size, places, image_url, share_code
             FROM trips
             ORDER BY id DESC`
        );
        res.json(result.rows);
    } catch (error) {
        console.error(error);
        res.status(500).json({ error: 'Could not get trips' });
    }
});

app.post('/api/trips', async (req, res) => {
    try {
        const { destination, start_date, end_date, budget, group_size, places, image_url } = req.body;

        if (!destination || !start_date || !end_date) {
            return res.status(400).json({ error: 'Please enter destination and dates' });
        }

        if (end_date < start_date) {
            return res.status(400).json({ error: 'End date must be after start date' });
        }

        const parsedGroupSize = Math.max(1, Number(group_size || 2));
        const shareCode = crypto.randomBytes(3).toString('hex').toUpperCase();
        const ownerToken = crypto.randomBytes(32).toString('hex');

        const result = await pool.query(
            `INSERT INTO trips
             (destination, start_date, end_date, budget, group_size, places, image_url, share_code, owner_token)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
             RETURNING id, destination, start_date, end_date, budget, group_size, places, image_url, share_code`,
            [
                destination,
                start_date,
                end_date,
                budget === '' || budget === undefined ? null : budget,
                parsedGroupSize,
                places || '',
                (image_url || '').trim(),
                shareCode,
                ownerToken
            ]
        );

        res.status(201).json({
            ...result.rows[0],
            owner_token: ownerToken
        });
    } catch (error) {
        console.error(error);
        res.status(500).json({ error: 'Could not create trip' });
    }
});

app.get('/api/trips/code/:code', async (req, res) => {
    try {
        const code = req.params.code.toUpperCase();
        const result = await pool.query(
            `SELECT id, destination, start_date, end_date,
                    budget, group_size, places, image_url, share_code
             FROM trips
             WHERE share_code = $1`,
            [code]
        );

        if (result.rows.length === 0) {
            return res.status(404).json({ deleted: true, error: 'This trip no longer exists or was deleted by its creator.' });
        }

        res.json(result.rows[0]);
    } catch (error) {
        console.error(error);
        res.status(500).json({ error: 'Could not find trip' });
    }
});

app.put('/api/trips/:id', async (req, res) => {
    try {
        const { destination, start_date, end_date, budget, group_size, places, image_url, share_code } = req.body;

        if (!destination || !start_date || !end_date) {
            return res.status(400).json({ error: 'Please enter destination and dates' });
        }

        if (end_date < start_date) {
            return res.status(400).json({ error: 'End date must be after start date' });
        }

        const parsedGroupSize = Math.max(1, Number(group_size || 2));

        const result = await pool.query(
            `UPDATE trips
             SET destination = $1,
                 start_date = $2,
                 end_date = $3,
                 budget = $4,
                 group_size = $5,
                 places = $6,
                 image_url = $7
             WHERE id = $8 AND share_code = $9
             RETURNING id, destination, start_date, end_date, budget, group_size, places, image_url, share_code`,
            [
                destination,
                start_date,
                end_date,
                budget === '' || budget === undefined ? null : budget,
                parsedGroupSize,
                places || '',
                (image_url || '').trim(),
                req.params.id,
                String(share_code || '').toUpperCase()
            ]
        );

        if (result.rows.length === 0) {
            return res.status(404).json({ deleted: true, error: 'Trip was deleted or share code is incorrect.' });
        }

        res.json(result.rows[0]);
    } catch (error) {
        console.error(error);
        res.status(500).json({ error: 'Could not update trip' });
    }
});

app.delete('/api/trips/:id', async (req, res) => {
    try {
        const ownerToken = req.headers['x-owner-token'];

        if (!ownerToken) {
            return res.status(403).json({ error: 'Only the trip creator can delete this trip' });
        }

        const result = await pool.query(
            `DELETE FROM trips
             WHERE id = $1 AND owner_token = $2
             RETURNING id`,
            [req.params.id, ownerToken]
        );

        if (result.rows.length === 0) {
            return res.status(403).json({ error: 'You are not allowed to delete this trip' });
        }

        res.json({ message: 'Trip deleted successfully' });
    } catch (error) {
        console.error(error);
        res.status(500).json({ error: 'Could not delete trip' });
    }
});

app.get('/api/trips/:id/details', async (req, res) => {
    try {
        const tripId = Number(req.params.id);
        const tripCheck = await pool.query(
            'SELECT id, destination, start_date, end_date, budget, group_size, places, image_url, share_code FROM trips WHERE id = $1',
            [tripId]
        );
        if (tripCheck.rows.length === 0) {
            return res.status(404).json({ deleted: true, error: 'This trip was deleted by the creator.' });
        }

        const [activities, expenses, suggestions, notes, checklist] = await Promise.all([
            pool.query('SELECT * FROM trip_activities WHERE trip_id = $1 ORDER BY day_number ASC, id ASC', [tripId]),
            pool.query('SELECT * FROM trip_expenses WHERE trip_id = $1 ORDER BY id DESC', [tripId]),
            pool.query('SELECT * FROM trip_suggestions WHERE trip_id = $1 ORDER BY votes_count DESC, id ASC', [tripId]),
            pool.query('SELECT * FROM trip_notes WHERE trip_id = $1 ORDER BY id DESC', [tripId]),
            pool.query('SELECT * FROM trip_checklist WHERE trip_id = $1 ORDER BY is_done ASC, id ASC', [tripId])
        ]);

        const totalSpent = expenses.rows.reduce((sum, item) => sum + Number(item.amount || 0), 0);
        const budgetVal = tripCheck.rows[0].budget !== null ? Number(tripCheck.rows[0].budget) : null;
        const remainingBudget = budgetVal !== null ? budgetVal - totalSpent : null;
        const groupSize = Number(tripCheck.rows[0].group_size || 1);
        const perPersonBudget = budgetVal !== null ? budgetVal / groupSize : null;
        const perPersonSpent = totalSpent / groupSize;

        res.json({
            trip: tripCheck.rows[0],
            activities: activities.rows,
            expenses: expenses.rows,
            budgetSummary: {
                budget: budgetVal,
                groupSize,
                totalSpent,
                remainingBudget,
                perPersonBudget,
                perPersonSpent
            },
            suggestions: suggestions.rows,
            notes: notes.rows,
            checklist: checklist.rows
        });
    } catch (error) {
        console.error(error);
        res.status(500).json({ error: 'Could not load trip details' });
    }
});

app.post('/api/trips/:id/activities', async (req, res) => {
    try {
        const { share_code, day_number, time_slot, title, notes } = req.body;
        const trip = await verifyTripAndCode(req.params.id, share_code);
        if (!trip) return res.status(404).json({ deleted: true, error: 'Trip was deleted or invalid share code' });
        if (!day_number || !title) return res.status(400).json({ error: 'Day number and activity title are required' });

        const result = await pool.query(
            `INSERT INTO trip_activities (trip_id, day_number, time_slot, title, notes)
             VALUES ($1, $2, $3, $4, $5) RETURNING *`,
            [req.params.id, Number(day_number), time_slot || '', title.trim(), notes || '']
        );
        res.status(201).json(result.rows[0]);
    } catch (error) {
        console.error(error);
        res.status(500).json({ error: 'Could not add activity' });
    }
});

app.delete('/api/trips/:id/activities/:activityId', async (req, res) => {
    try {
        const trip = await verifyTripAndCode(req.params.id, req.query.share_code);
        if (!trip) return res.status(404).json({ deleted: true, error: 'Trip was deleted or invalid share code' });

        await pool.query('DELETE FROM trip_activities WHERE id = $1 AND trip_id = $2', [req.params.activityId, req.params.id]);
        res.json({ message: 'Activity removed' });
    } catch (error) {
        console.error(error);
        res.status(500).json({ error: 'Could not delete activity' });
    }
});

app.post('/api/trips/:id/expenses', async (req, res) => {
    try {
        const { share_code, title, amount, paid_by, split_count } = req.body;
        const trip = await verifyTripAndCode(req.params.id, share_code);
        if (!trip) return res.status(404).json({ deleted: true, error: 'Trip was deleted or invalid share code' });
        if (!title || !amount || Number(amount) <= 0 || !paid_by) {
            return res.status(400).json({ error: 'Valid title, positive amount, and payer name are required' });
        }

        const effectiveSplit = split_count ? Math.max(1, Number(split_count)) : Math.max(1, Number(trip.group_size || 1));

        const result = await pool.query(
            `INSERT INTO trip_expenses (trip_id, title, amount, paid_by, split_count)
             VALUES ($1, $2, $3, $4, $5) RETURNING *`,
            [req.params.id, title.trim(), Number(amount), paid_by.trim(), effectiveSplit]
        );
        res.status(201).json(result.rows[0]);
    } catch (error) {
        console.error(error);
        res.status(500).json({ error: 'Could not add expense' });
    }
});

app.put('/api/trips/:id/expenses/:expenseId', async (req, res) => {
    try {
        const { share_code, title, amount, paid_by, split_count } = req.body;
        const trip = await verifyTripAndCode(req.params.id, share_code);
        if (!trip) return res.status(404).json({ deleted: true, error: 'Trip was deleted or invalid share code' });
        if (!title || !amount || Number(amount) <= 0 || !paid_by) {
            return res.status(400).json({ error: 'Valid title, positive amount, and payer name are required' });
        }

        const effectiveSplit = split_count ? Math.max(1, Number(split_count)) : Math.max(1, Number(trip.group_size || 1));

        const result = await pool.query(
            `UPDATE trip_expenses
             SET title = $1, amount = $2, paid_by = $3, split_count = $4
             WHERE id = $5 AND trip_id = $6
             RETURNING *`,
            [title.trim(), Number(amount), paid_by.trim(), effectiveSplit, req.params.expenseId, req.params.id]
        );

        if (result.rows.length === 0) return res.status(404).json({ error: 'Expense not found' });
        res.json(result.rows[0]);
    } catch (error) {
        console.error(error);
        res.status(500).json({ error: 'Could not update expense' });
    }
});

app.post('/api/trips/:id/suggestions', async (req, res) => {
    try {
        const { share_code, place_name, suggested_by } = req.body;
        const trip = await verifyTripAndCode(req.params.id, share_code);
        if (!trip) return res.status(404).json({ deleted: true, error: 'Trip was deleted or invalid share code' });
        if (!place_name) return res.status(400).json({ error: 'Suggestion name is required' });

        const result = await pool.query(
            `INSERT INTO trip_suggestions (trip_id, place_name, suggested_by, votes_count)
             VALUES ($1, $2, $3, 1) RETURNING *`,
            [req.params.id, place_name.trim(), (suggested_by || 'Member').trim()]
        );
        res.status(201).json(result.rows[0]);
    } catch (error) {
        console.error(error);
        res.status(500).json({ error: 'Could not add suggestion' });
    }
});

app.post('/api/trips/:id/suggestions/:suggestionId/vote', async (req, res) => {
    try {
        const { share_code, delta } = req.body;
        const trip = await verifyTripAndCode(req.params.id, share_code);
        if (!trip) return res.status(404).json({ deleted: true, error: 'Trip was deleted or invalid share code' });

        const step = Number(delta) === -1 ? -1 : 1;
        const result = await pool.query(
            `UPDATE trip_suggestions
             SET votes_count = GREATEST(0, votes_count + $1)
             WHERE id = $2 AND trip_id = $3
             RETURNING *`,
            [step, req.params.suggestionId, req.params.id]
        );
        if (result.rows.length === 0) return res.status(404).json({ error: 'Suggestion not found' });
        res.json(result.rows[0]);
    } catch (error) {
        console.error(error);
        res.status(500).json({ error: 'Could not register vote' });
    }
});

app.post('/api/trips/:id/notes', async (req, res) => {
    try {
        const { share_code, author_name, content } = req.body;
        const trip = await verifyTripAndCode(req.params.id, share_code);
        if (!trip) return res.status(404).json({ deleted: true, error: 'Trip was deleted or invalid share code' });
        if (!author_name || !content) return res.status(400).json({ error: 'Author name and note text are required' });

        const result = await pool.query(
            `INSERT INTO trip_notes (trip_id, author_name, content)
             VALUES ($1, $2, $3) RETURNING *`,
            [req.params.id, author_name.trim(), content.trim()]
        );
        res.status(201).json(result.rows[0]);
    } catch (error) {
        console.error(error);
        res.status(500).json({ error: 'Could not add note' });
    }
});

app.post('/api/trips/:id/checklist', async (req, res) => {
    try {
        const { share_code, item_name, assigned_to } = req.body;
        const trip = await verifyTripAndCode(req.params.id, share_code);
        if (!trip) return res.status(404).json({ deleted: true, error: 'Trip was deleted or invalid share code' });
        if (!item_name) return res.status(400).json({ error: 'Checklist item name is required' });

        const result = await pool.query(
            `INSERT INTO trip_checklist (trip_id, item_name, assigned_to, is_done)
             VALUES ($1, $2, $3, FALSE) RETURNING *`,
            [req.params.id, item_name.trim(), (assigned_to || '').trim()]
        );
        res.status(201).json(result.rows[0]);
    } catch (error) {
        console.error(error);
        res.status(500).json({ error: 'Could not add checklist item' });
    }
});

app.patch('/api/trips/:id/checklist/:itemId/toggle', async (req, res) => {
    try {
        const { share_code } = req.body;
        const trip = await verifyTripAndCode(req.params.id, share_code);
        if (!trip) return res.status(404).json({ deleted: true, error: 'Trip was deleted or invalid share code' });

        const result = await pool.query(
            `UPDATE trip_checklist
             SET is_done = NOT is_done
             WHERE id = $1 AND trip_id = $2
             RETURNING *`,
            [req.params.itemId, req.params.id]
        );
        if (result.rows.length === 0) return res.status(404).json({ error: 'Checklist item not found' });
        res.json(result.rows[0]);
    } catch (error) {
        console.error(error);
        res.status(500).json({ error: 'Could not toggle item' });
    }
});

initDatabase()
    .then(() => {
        app.listen(PORT, '0.0.0.0', () => {
            console.log(`Server (${NODE_ID}) is running on port ${PORT}`);
        });
    })
    .catch(err => {
        console.error('Failed to initialize database:', err);
        process.exit(1);
    });