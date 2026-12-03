import type { Server as HttpServer } from 'node:http';
import { Server } from 'socket.io';
import { verifyToken } from './auth.js';
import { isAdminEmail } from './admin.js';
import { prisma } from './prisma.js';

/**
 * Server → browser "something changed" events over Socket.IO.
 *
 * The events carry no data on purpose: the client refetches the REST endpoint
 * it already uses, so the REST routes stay the single source of truth and a
 * missed event only costs freshness (polling remains as a slow fallback).
 *
 * Rooms: `user:<id>` for one account, `admins` for the owner console.
 * Single process only. With several PM2 instances, add the Redis adapter.
 */
export type RealtimeEvent =
  /** Signals, outcomes or open trades changed: refetch /dashboard. */
  | 'dashboard:changed'
  /** The user's notification list changed: refetch /notifications. */
  | 'notifications:changed'
  /** The user's journal changed (MT5 sync, auto-close): refetch /journal. */
  | 'journal:changed'
  /** The user's MT5 link status changed: refetch /mt5. */
  | 'mt5:changed'
  /** Admins only: a backtest started or finished: refetch /admin/backtest. */
  | 'backtest:changed';

/** Served under /api so any proxy that forwards /api forwards this too. */
export const REALTIME_PATH = '/api/socket.io';

let io: Server | null = null;

export function initRealtime(
  server: HttpServer,
  isAllowedOrigin: (origin: string | undefined) => boolean
) {
  io = new Server(server, {
    path: REALTIME_PATH,
    cors: {
      origin: (origin, callback) => callback(null, isAllowedOrigin(origin)),
    },
  });

  // Same JWT as the REST API, sent in the handshake's `auth` payload.
  io.use((socket, next) => {
    const token = socket.handshake.auth?.token;
    if (typeof token !== 'string' || !token) {
      return next(new Error('unauthorized'));
    }
    try {
      const payload = verifyToken(token);
      socket.data.userId = Number(payload.sub);
      if (!Number.isFinite(socket.data.userId)) throw new Error('bad sub');
      next();
    } catch {
      next(new Error('unauthorized'));
    }
  });

  io.on('connection', async (socket) => {
    const userId = socket.data.userId as number;
    await socket.join(`user:${userId}`);
    // Admin status comes from the account's current email, as in requireAdmin.
    const user = await prisma.user
      .findUnique({ where: { id: userId }, select: { email: true } })
      .catch(() => null);
    if (isAdminEmail(user?.email)) await socket.join('admins');
  });

  return io;
}

export function emitToUser(userId: number, event: RealtimeEvent) {
  io?.to(`user:${userId}`).emit(event);
}

export function emitToUsers(userIds: Iterable<number>, event: RealtimeEvent) {
  if (!io) return;
  const rooms = [...new Set(userIds)].map((id) => `user:${id}`);
  if (rooms.length > 0) io.to(rooms).emit(event);
}

export function emitToAdmins(event: RealtimeEvent) {
  io?.to('admins').emit(event);
}

export function emitToAll(event: RealtimeEvent) {
  io?.emit(event);
}

export function closeRealtime() {
  // Closes client connections only; the HTTP server is closed by the caller.
  io?.disconnectSockets(true);
}
