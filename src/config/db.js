import mysql from 'mysql2/promise';

const host = process.env.DB_HOST || 'localhost';
const useSsl = process.env.DB_SSL === 'true' || (host !== 'localhost' && host !== '127.0.0.1');

export const pool = mysql.createPool({
  host:               host     || 'localhost',
  port:               parseInt(process.env.DB_PORT) || 3306,
  user:               process.env.DB_USER     || 'root',
  password:           process.env.DB_PASSWORD || '1234',
  database:           process.env.DB_NAME     || 'tourism_db',
  waitForConnections: true,
  connectionLimit:    10,
  queueLimit:         0,
  // Abort connection attempt after 30 s (a serverless DB may take 15-20 s to wake up from hibernation)
  connectTimeout:     30000,
  // Return dates as strings to avoid client-side timezone shifting
  dateStrings:        true,
  // Serialize JS Date params as Philippine (UTC+8) wall-clock so writes are
  // host-independent and consistent with NOW()/CURDATE() under the session
  // time zone set below.
  timezone:           '+08:00',
  supportBigNumbers:  true,
  bigNumberStrings:   false,
  enableKeepAlive:    true,
  keepAliveInitialDelay: 10000,
  ssl: useSsl ? { minVersion: 'TLSv1.2', rejectUnauthorized: true } : undefined,
});

// Pin every connection's session time zone to Asia/Manila (UTC+8) so SQL-side
// NOW(), CURDATE() and date arithmetic reflect the app's canonical timezone.
pool.on('connection', (conn) => {
  conn.query("SET time_zone = '+08:00'", (err) => {
    if (err) console.error('Failed to set session time zone:', err.message);
  });
});


export async function testConnection() {
  try {
    const conn = await pool.getConnection();
    console.log('✅ MySQL connected successfully');
    conn.release();
  } catch (err) {
    console.error('❌ MySQL connection failed:', err.message);
    process.exit(1);
  }
}

export async function queryWithRetry(fn, retries = 1) {
  try {
    return await fn();
  } catch (err) {
    if (retries > 0 && err.code === 'ETIMEDOUT') {
      await new Promise(r => setTimeout(r, 500));
      return queryWithRetry(fn, retries - 1);
    }
    throw err;
  }
}

export default { pool, testConnection, queryWithRetry };