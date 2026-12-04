import { Injectable, Logger } from '@nestjs/common';
import { Server } from 'socket.io';

/**
 * The one place that pushes to a connected person.
 *
 * HTTP is the record; this is the nudge. Every emit is best-effort — a message that fails to reach a socket is still stored, and
 * the client polls when it opens a screen, so a dropped socket delays a message instead of losing it.
 */
@Injectable()
export class RealtimeService {
  private readonly logger = new Logger(RealtimeService.name);
  private server: Server | null = null;

  attach(server: Server) {
    this.server = server;
  }

  emitToUser(userId: string, event: string, payload: any): void {
    if (!this.server || !userId) return;
    try {
      this.server.to(`user:${userId}`).emit(event, payload);
    } catch (e: any) {
      this.logger.warn(`emit ${event} → ${userId} failed: ${e?.message || e}`);
    }
  }

  emitToUsers(userIds: Array<string | null | undefined>, event: string, payload: any): void {
    const unique = [...new Set(userIds.filter(Boolean) as string[])];
    unique.forEach((id) => this.emitToUser(id, event, payload));
  }

  /** True when the person has at least one live socket — used to decide whether a fallback nudge is needed. */
  isOnline(userId: string): boolean {
    if (!this.server || !userId) return false;
    const room = this.server.sockets?.adapter?.rooms?.get(`user:${userId}`);
    return Boolean(room && room.size > 0);
  }
}
