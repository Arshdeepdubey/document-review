import express from 'express';
import cors from 'cors';
import { config } from './config.js';
import { documentsRouter } from './routes/documents.js';
import { valuesRouter } from './routes/values.js';

const app = express();
app.use(cors());
app.use(express.json());

app.get('/health', (_req, res) => res.json({ ok: true }));
app.use('/documents', documentsRouter);
app.use('/values', valuesRouter);

// Express 5 forwards async errors here.
app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  console.error(err);
  res.status(500).json({ error: err instanceof Error ? err.message : 'internal error' });
});

app.listen(config.port, () => console.log(`api on http://localhost:${config.port}`));
