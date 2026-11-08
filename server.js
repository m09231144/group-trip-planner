require('dotenv').config();

const express = require('express');
const path = require('path');
const crypto = require('crypto');
const { Pool, types } = require('pg');

types.setTypeParser(1082, value => value);

const app = express();
const PORT = process.env.PORT || 3002;

const pool = new Pool({
    connectionString: process.env.DATABASE_URL
});

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// اختبار الاتصال بقاعدة البيانات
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

// جلب الرحلات
app.get('/api/trips', async (req, res) => {
    try {
        const result = await pool.query(
            `SELECT id, destination, start_date, end_date,
                    budget, places, share_code
             FROM trips
             ORDER BY id DESC`
        );

        res.json(result.rows);
    } catch (error) {
        console.error(error);
        res.status(500).json({ error: 'Could not get trips' });
    }
});

// إنشاء رحلة جديدة
app.post('/api/trips', async (req, res) => {
    try {
        const {
            destination,
            start_date,
            end_date,
            budget,
            places
        } = req.body;

        if (!destination || !start_date || !end_date) {
            return res.status(400).json({
                error: 'Please enter destination and dates'
            });
        }

        if (end_date < start_date) {
            return res.status(400).json({
                error: 'End date must be after start date'
            });
        }

        const shareCode = crypto.randomBytes(3)
            .toString('hex')
            .toUpperCase();

        const ownerToken = crypto.randomBytes(32).toString('hex');

        const result = await pool.query(
            `INSERT INTO trips
             (destination, start_date, end_date, budget,
              places, share_code, owner_token)
             VALUES ($1, $2, $3, $4, $5, $6, $7)
             RETURNING id, destination, start_date, end_date,
                       budget, places, share_code`,
            [
                destination,
                start_date,
                end_date,
                budget || null,
                places || '',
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

// البحث عن رحلة باستخدام كود المشاركة
app.get('/api/trips/code/:code', async (req, res) => {
    try {
        const code = req.params.code.toUpperCase();

        const result = await pool.query(
            `SELECT id, destination, start_date, end_date,
                    budget, places, share_code
             FROM trips
             WHERE share_code = $1`,
            [code]
        );

        if (result.rows.length === 0) {
            return res.status(404).json({
                error: 'Trip not found. Check the code.'
            });
        }

        res.json(result.rows[0]);
    } catch (error) {
        console.error(error);
        res.status(500).json({ error: 'Could not find trip' });
    }
});

// تعديل رحلة
app.put('/api/trips/:id', async (req, res) => {
    try {
        const {
            destination,
            start_date,
            end_date,
            budget,
            places,
            share_code
        } = req.body;

        if (!destination || !start_date || !end_date) {
            return res.status(400).json({
                error: 'Please enter destination and dates'
            });
        }

        if (end_date < start_date) {
            return res.status(400).json({
                error: 'End date must be after start date'
            });
        }

        const result = await pool.query(
            `UPDATE trips
             SET destination = $1,
                 start_date = $2,
                 end_date = $3,
                 budget = $4,
                 places = $5
             WHERE id = $6 AND share_code = $7
             RETURNING id, destination, start_date, end_date,
                       budget, places, share_code`,
            [
                destination,
                start_date,
                end_date,
                budget || null,
                places || '',
                req.params.id,
                String(share_code || '').toUpperCase()
            ]
        );

        if (result.rows.length === 0) {
            return res.status(404).json({
                error: 'Trip not found or share code is incorrect'
            });
        }

        res.json(result.rows[0]);
    } catch (error) {
        console.error(error);
        res.status(500).json({ error: 'Could not update trip' });
    }
});

// حذف رحلة - يحتاج رمز صاحبة الرحلة
app.delete('/api/trips/:id', async (req, res) => {
    try {
        const ownerToken = req.headers['x-owner-token'];

        if (!ownerToken) {
            return res.status(403).json({
                error: 'Only the trip creator can delete this trip'
            });
        }

        const result = await pool.query(
            `DELETE FROM trips
             WHERE id = $1 AND owner_token = $2
             RETURNING id`,
            [req.params.id, ownerToken]
        );

        if (result.rows.length === 0) {
            return res.status(403).json({
                error: 'You are not allowed to delete this trip'
            });
        }

        res.json({ message: 'Trip deleted successfully' });
    } catch (error) {
        console.error(error);
        res.status(500).json({ error: 'Could not delete trip' });
    }
});

// تشغيل السيرفر
app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server is running on port ${PORT}`);
});