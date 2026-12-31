'use strict';

/**
 * Vercel entry point. Every request (except static files in /public) is routed here
 * by vercel.json and handled by the same Express app used locally.
 */
const { createApp } = require('../server');
const { validateConfig } = require('../config');
const { initDatabase } = require('../db/pool');

const problems = validateConfig();
if (problems.length) console.error('Configuration errors:\n - ' + problems.join('\n - '));

initDatabase();
module.exports = createApp();
