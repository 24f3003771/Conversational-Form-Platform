import path from 'node:path';

export const PORT = Number(process.env.PORT || 4000);
export const BASE_URL = (process.env.PUBLIC_BASE_URL || `http://localhost:${PORT}`).replace(/\/$/, '');
export const DATA_DIR = path.resolve(process.env.FORMCHAT_DATA_DIR || 'data');
export const MAX_PAGE = 100;
