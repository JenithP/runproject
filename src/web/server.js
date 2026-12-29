import express from 'express';
import cors from 'cors';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';

import {
  rangeLeaderboard,
  departmentStats,
  dailySeries,
  listRecordsInRange,
} from '../services/stats.js';
import { getSettings, saveSettings, getRoster, saveRosterMonth } from '../services/config.js';
import { updateRecordAdmin, deleteRecordAdmin } from '../services/records.js';
import {
  listEvents,
  createEvent,
  updateEvent,
  deleteEvent,
  listAnnouncements,
  createAnnouncement,
  deleteAnnouncement,
} from '../services/events.js';
import { broadcastTopEvent } from '../bot/announce.js';

// 번들 환경(Netlify 함수)에서는 import.meta.url 이 undefined 일 수 있어 방어적으로 계산.
// 함수에서는 정적 서빙을 안 하므로 경로가 없어도 무방.
let WEB_DIST;
try {
  const here = path.dirname(fileURLToPath(import.meta.url));
  WEB_DIST = path.resolve(here, '../../web/dist');
} catch {
  WEB_DIST = path.resolve(process.cwd(), 'web/dist');
}

export const WEBHOOK_PATH = '/telegram-webhook';

/** 간단 비밀번호 인증 미들웨어 */
function adminAuth(req, res, next) {
  const pw = req.get('x-admin-password') || req.query.pw;
  if (!process.env.ADMIN_PASSWORD) return next(); // 미설정시 통과(개발 편의)
  if (pw === process.env.ADMIN_PASSWORD) return next();
  return res.status(401).json({ error: '인증 실패' });
}

const asyncH = (fn) => (req, res) =>
  Promise.resolve(fn(req, res)).catch((e) => {
    console.error('[api]', e);
    // Firestore 일일 사용량 초과 (gRPC 8)
    if (e?.code === 8) {
      return res.status(503).json({ error: 'DB 하루 사용 한도를 넘었어요. 한도가 초기화된 뒤 다시 조회해 주세요.' });
    }
    res.status(500).json({ error: e.message });
  });

export function createWebApp(bot) {
  const app = express();
  app.use(cors());
  app.use(express.json());

  const api = express.Router();

  // ── 인증 ──
  api.post('/login', (req, res) => {
    const { password } = req.body || {};
    if (!process.env.ADMIN_PASSWORD || password === process.env.ADMIN_PASSWORD) {
      return res.json({ ok: true });
    }
    res.status(401).json({ ok: false, error: '비밀번호가 올바르지 않습니다.' });
  });

  api.use(adminAuth);

  // ── 통계 ──
  api.get(
    '/stats/leaderboard',
    asyncH(async (req, res) => {
      const { start, end, gender, department, sortBy } = req.query;
      res.json(await rangeLeaderboard({ start, end, gender, department, sortBy }));
    })
  );
  api.get(
    '/stats/departments',
    asyncH(async (req, res) => {
      const { start, end } = req.query;
      res.json(await departmentStats({ start, end }));
    })
  );
  api.get(
    '/stats/daily',
    asyncH(async (req, res) => {
      const { start, end } = req.query;
      res.json(await dailySeries({ start, end }));
    })
  );
  api.get(
    '/stats/records',
    asyncH(async (req, res) => {
      const { start, end, gender, department } = req.query;
      res.json(await listRecordsInRange({ start, end, gender, department }));
    })
  );

  // ── 기록 수정/삭제 (관리자) ──
  api.patch(
    '/records/:id',
    asyncH(async (req, res) => res.json(await updateRecordAdmin(req.params.id, req.body)))
  );
  api.delete(
    '/records/:id',
    asyncH(async (req, res) => res.json({ ok: await deleteRecordAdmin(req.params.id) }))
  );

  // ── 부서별 출결재적 ──
  api.get('/roster', asyncH(async (_req, res) => res.json(await getRoster())));
  api.put(
    '/roster/:month',
    asyncH(async (req, res) => res.json(await saveRosterMonth(req.params.month, req.body)))
  );

  // ── 이벤트 ──
  api.get('/events', asyncH(async (_req, res) => res.json(await listEvents())));
  api.post(
    '/events',
    asyncH(async (req, res) => res.json(await createEvent(req.body)))
  );
  api.patch(
    '/events/:id',
    asyncH(async (req, res) => {
      await updateEvent(req.params.id, req.body);
      res.json({ ok: true });
    })
  );
  api.delete(
    '/events/:id',
    asyncH(async (req, res) => {
      await deleteEvent(req.params.id);
      res.json({ ok: true });
    })
  );
  // 수동 공지 발송
  api.post(
    '/events/broadcast',
    asyncH(async (_req, res) => {
      if (!bot) return res.status(503).json({ error: '봇이 실행 중이 아닙니다.' });
      res.json(await broadcastTopEvent(bot));
    })
  );

  // ── 공지 ──
  api.get('/announcements', asyncH(async (_req, res) => res.json(await listAnnouncements())));
  api.post(
    '/announcements',
    asyncH(async (req, res) => res.json(await createAnnouncement(req.body)))
  );
  api.delete(
    '/announcements/:id',
    asyncH(async (req, res) => {
      await deleteAnnouncement(req.params.id);
      res.json({ ok: true });
    })
  );

  // ── 설정(등급/주간목표) ──
  api.get('/config', asyncH(async (_req, res) => res.json(await getSettings())));
  api.put(
    '/config',
    asyncH(async (req, res) => res.json(await saveSettings(req.body)))
  );

  app.use('/api', api);
  app.get('/health', (_req, res) => res.json({ ok: true }));

  // ── 텔레그램 webhook (POST). SPA fallback보다 먼저 등록 ──
  if (bot) app.use(bot.webhookCallback(WEBHOOK_PATH));

  // ── 프론트엔드(빌드 결과) 정적 서빙 + SPA fallback ──
  if (fs.existsSync(WEB_DIST)) {
    app.use(express.static(WEB_DIST));
    app.get('*', (req, res, next) => {
      if (req.path.startsWith('/api')) return next();
      res.sendFile(path.join(WEB_DIST, 'index.html'));
    });
  } else {
    app.get('/', (_req, res) =>
      res.send('웹 관리자 빌드가 없습니다. `npm run build:web` 후 다시 시작하세요.')
    );
  }

  return app;
}
