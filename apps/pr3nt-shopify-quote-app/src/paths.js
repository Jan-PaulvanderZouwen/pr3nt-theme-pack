// Alle mappen van de app op één plek. DATA_DIR en UPLOAD_DIR in .env mogen relatief zijn: dan tellen ze vanaf de app-map
// (apps/pr3nt-shopify-quote-app), waar dit bestand ook staat in een submap wordt geïmporteerd.
import 'dotenv/config';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const fromRoot = (value) => path.resolve(appRoot, value);
export const dataDir = fromRoot(process.env.DATA_DIR || 'data');
export const uploadDir = fromRoot(process.env.UPLOAD_DIR || 'uploads/quotes');
export const publicDir = fromRoot('public');
