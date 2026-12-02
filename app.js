require('dotenv').config();
const express = require('express');
const fs = require('node:fs/promises');
const path = require('node:path');
const multer = require('multer');
const mysql = require('mysql2/promise');

const app = express();
const uploadsPath = path.join(__dirname, 'uploads');

app.use(express.static(path.join(__dirname, 'static'), { index: false }));
app.use(express.urlencoded({ extended: true }));
app.use(express.json());
app.use('/uploads', express.static(uploadsPath));

app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));

const storage = multer.diskStorage({
    destination: (req, file, callback) => callback(null, uploadsPath),
    filename: (req, file, callback) => {
        callback(null, `${Date.now()}-${Math.round(Math.random() * 1e9)}${path.extname(file.originalname)}`);
    }
});
const upload = multer({
    storage,
    limits: {
        files: 10,
        fileSize: 5 * 1024 * 1024
    },
    fileFilter: (req, file, callback) => {
        if (!file.mimetype.startsWith('image/')) {
            return callback(new Error('Only image files are allowed'));
        }
        callback(null, true);
    }
});

const db = mysql.createPool({
    host: process.env.HOST_URL,
    port: Number(process.env.DB_PORT || process.env.PORT) || 3306,
    user: process.env.DB_USER,
    password: process.env.PASSWORD,
    database: process.env.DATABASE_NAME,
    waitForConnections: true,
    connectionLimit: 10,
    charset: 'utf8mb4'
});

async function initializeDatabase() {
    await db.execute(`
        CREATE TABLE IF NOT EXISTS ads (
            id INT UNSIGNED NOT NULL AUTO_INCREMENT,
            title VARCHAR(255) NOT NULL,
            description TEXT NOT NULL,
            created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            PRIMARY KEY (id)
        ) ENGINE=InnoDB
    `);
    await db.execute(`
        CREATE TABLE IF NOT EXISTS ad_images (
            id INT UNSIGNED NOT NULL AUTO_INCREMENT,
            ad_id INT UNSIGNED NOT NULL,
            filename VARCHAR(255) NOT NULL,
            position TINYINT UNSIGNED NOT NULL DEFAULT 0,
            PRIMARY KEY (id),
            KEY ad_images_ad_id_position (ad_id, position),
            CONSTRAINT fk_ad_images_ad
                FOREIGN KEY (ad_id) REFERENCES ads(id)
                ON DELETE CASCADE
        ) ENGINE=InnoDB
    `);
}

async function readAds() {
    const [rows] = await db.query(`
        SELECT ads.id, ads.title, ads.description, ad_images.filename
        FROM ads
        LEFT JOIN ad_images ON ad_images.ad_id = ads.id
        ORDER BY ads.id ASC, ad_images.position ASC
    `);

    const products = new Map();
    for (const row of rows) {
        if (!products.has(row.id)) {
            products.set(row.id, {
                id: row.id,
                title: row.title,
                description: row.description,
                image: []
            });
        }
        if (row.filename) {
            products.get(row.id).image.push(row.filename);
        }
    }
    return [...products.values()];
}

async function migrateExistingAds() {
    const [[{ count }]] = await db.query('SELECT COUNT(*) AS count FROM ads');
    if (count > 0) {
        return;
    }

    const adsPath = path.join(__dirname, 'ads.json');
    let existingAds;
    try {
        existingAds = JSON.parse(await fs.readFile(adsPath, 'utf8'));
    } catch (error) {
        if (error.code !== 'ENOENT') {
            throw error;
        }
        return;
    }
    if (!Array.isArray(existingAds)) {
        return;
    }

    for (const existingAd of existingAds) {
        const [result] = await db.execute(
            'INSERT INTO ads (title, description) VALUES (?, ?)',
            [existingAd.title, existingAd.description]
        );
        const images = Array.isArray(existingAd.image) ? existingAd.image : [];
        await Promise.all(images.map((filename, position) =>
            db.execute(
                'INSERT INTO ad_images (ad_id, filename, position) VALUES (?, ?, ?)',
                [result.insertId, filename, position]
            )
        ));
    }
}

app.get('/', async (req, res) => {
    try {
        res.render('index', { products: await readAds() });
    } catch (error) {
        console.error('Could not load products:', error);
        res.status(500).send('Could not load products');
    }
});

app.get('/ads', async (req, res) => {
    try {
        res.json(await readAds());
    } catch (error) {
        console.error('Could not load products:', error);
        res.status(500).json({ error: 'Could not load products' });
    }
});

app.get('/post/:id', async (req, res) => {
    try {
        const productId = Number(req.params.id);
        if (!Number.isInteger(productId) || productId < 1) {
            return res.status(404).render('notfound');
        }
        const products = await readAds();
        const product = products.find((item) => item.id === productId);
        if (!product) {
            return res.status(404).render('notfound');
        }
        res.render('post', { products: product });
    } catch (error) {
        console.error('Could not load product:', error);
        res.status(500).send('Could not load product');
    }
});

app.post('/add', upload.array('image'), async (req, res) => {
    const title = req.body.title?.trim();
    const description = req.body.description?.trim();
    const images = req.files || [];

    if (!title || !description || images.length === 0) {
        await Promise.all(images.map((file) => fs.unlink(file.path).catch(() => {})));
        return res.status(400).json({ error: 'Title, description, and at least one image are required' });
    }

    const connection = await db.getConnection();
    try {
        await connection.beginTransaction();
        const [result] = await connection.execute(
            'INSERT INTO ads (title, description) VALUES (?, ?)',
            [title, description]
        );
        await Promise.all(images.map((file, position) =>
            connection.execute(
                'INSERT INTO ad_images (ad_id, filename, position) VALUES (?, ?, ?)',
                [result.insertId, file.filename, position]
            )
        ));
        await connection.commit();
        res.status(201).json({
            id: result.insertId,
            title,
            description,
            image: images.map((file) => file.filename)
        });
    } catch (error) {
        await connection.rollback();
        await Promise.all(images.map((file) => fs.unlink(file.path).catch(() => {})));
        console.error('Could not save product:', error);
        res.status(500).json({ error: 'Could not save product' });
    } finally {
        connection.release();
    }
});

app.use((error, req, res, next) => {
    if (error instanceof multer.MulterError) {
        const message = error.code === 'LIMIT_FILE_SIZE'
            ? 'Each image must be 5 MB or smaller'
            : 'Could not process the uploaded images';
        return res.status(400).json({ error: message });
    }

    if (error.message === 'Only image files are allowed') {
        return res.status(400).json({ error: error.message });
    }

    next(error);
});

app.use((req, res) => {
    res.status(404).render('notfound');
});

async function start() {
    await fs.mkdir(uploadsPath, { recursive: true });
    await initializeDatabase();
    await migrateExistingAds();
    const port = Number(process.env.APP_PORT) || 3000;
    app.listen(port, () => {
        console.log(`http://localhost:${port}`);
    });
}

start().catch((error) => {
    console.error('Could not start server:', error);
    process.exitCode = 1;
});
