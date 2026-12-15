const express = require('express');
const { addProduct } = require('../store');

const router = express.Router();

// description is optional: a product may be created without one.
router.post('/products', (req, res) => {
    const { name, description, stock } = req.body || {};
    if (!name) return res.status(400).json({ error: 'name is required' });
    const product = addProduct({ name, description, stock });
    res.status(201).json(product);
});

module.exports = router;
