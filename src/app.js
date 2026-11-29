import express from 'express';
import cors from 'cors';
import compression from 'compression';
import path from 'path';
import { fileURLToPath } from 'url';
import errorHandler from './middleware/errorHandler.js';
import verifyApiKey from './middleware/apiKey.js';
import registerRoutes from './routes/register.api.js';
import adminSetupRoutes from './routes/admin_setup.api.js';
import loginRoutes from './routes/login.api.js';
import profileRoutes from './routes/profile.api.js';
import accommodationRoutes from './routes/accommodation.api.js';
import attractionRoutes from './routes/attractions.api.js';
import guestEntryRoutes from './routes/guest_entry.api.js';
import guestRecordsRoutes from './routes/guest_records.api.js';
import roomRoutes from './routes/rooms.api.js';
import dashboardRoutes from './routes/dashboard.api.js';
import visitEntryRoutes from './routes/visit_entry.api.js';
import visitRecordRoutes from './routes/visit_record.api.js';
import messageRoutes from './routes/messages.api.js';
import reportRoutes from './routes/reports.api.js';
import activityLogsRoutes, { businessRouter as businessActivityLogsRoutes, attractionRouter as attractionActivityLogsRoutes } from './routes/activity_logs.api.js';
import analyticsRoutes from './routes/analytics.api.js';  

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();

// The API runs behind a reverse proxy (Render), so req.ip is the proxy's
// address unless we trust exactly one hop. Without this every client shares
// the same IP, which breaks IP-based rate limiting and audit logging.
app.set('trust proxy', 1);

// ── Middleware ────────────────────────────────────────────────
app.use(cors({
  origin: function (origin, callback) {
    const allowed = [
      'https://e-turismo.netlify.app',
      'https://tourism-appv1.netlify.app',
      'http://localhost:3000',
    ];
    if (!origin || allowed.includes(origin) || /^http:\/\/localhost:\d+$/.test(origin)) {
      callback(null, true);
    } else {
      callback(new Error('Not allowed by CORS'));
    }
  },
  credentials: true,
}));

app.use(express.json());
app.use(compression());
app.use(express.urlencoded({ extended: true }));
// ── Health check ──────────────────────────────────────────────
app.get('/health', async (req, res) => await res.json({ status: 'ok' }));

app.use(verifyApiKey); // Protect all subsequent API routes with API Key

app.use((req, res, next) => {
  // Middleware logic here
  console.log(`[${new Date().toISOString()}] ${req.method} ${req.url}`);
  next();
});

// Serve uploaded files statically
app.use('/uploads', express.static(path.join(__dirname, '../uploads')));

// ── Routes ────────────────────────────────────────────────────
app.use('/api/auth', registerRoutes);
app.use('/api/auth', adminSetupRoutes);
app.use('/api/auth', loginRoutes);
app.use('/api', profileRoutes);
app.use('/api/admin/accommodations', accommodationRoutes);
app.use('/api/admin/attractions', attractionRoutes);
app.use('/api/admin', reportRoutes);
app.use('/api/admin', activityLogsRoutes);
app.use('/api/business', businessActivityLogsRoutes);
app.use('/api/attraction', attractionActivityLogsRoutes);
app.use('/api/business', guestEntryRoutes);
app.use('/api/business', guestRecordsRoutes);
app.use('/api/business', roomRoutes);
app.use('/api/dashboard', dashboardRoutes);
app.use('/api/attraction/visit-entry', visitEntryRoutes);
app.use('/api/attraction', visitRecordRoutes);
app.use('/api/messages', messageRoutes);
app.use('/api/admin/analytics', analyticsRoutes);  

// ── Error handler (must be last) ──────────────────────────────
app.use(errorHandler);

export default app;
