import { Logger } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import {
  ConnectedSocket,
  MessageBody,
  OnGatewayConnection,
  OnGatewayDisconnect,
  OnGatewayInit,
  SubscribeMessage,
  WebSocketGateway,
  WebSocketServer,
} from '@nestjs/websockets';
import { Server, Socket } from 'socket.io';
import { RealtimeService } from './realtime.service';

/**
 * One socket per signed-in person, joined to a room named after their user id.
 *
 * Anything the backend wants to tell them — a pharmacist's reply, a notification — is emitted to that room, so delivery does not
 * depend on which screen is open. Auth is the same JWT the REST API uses; a socket without one is disconnected before it can join.
 */
@WebSocketGateway({
  namespace: '/realtime',
  cors: {
    origin: (_origin: any, callback: any) => callback(null, true),
    credentials: true,
  },
})
export class RealtimeGateway implements OnGatewayInit, OnGatewayConnection, OnGatewayDisconnect {
  @WebSocketServer()
  server: Server;

  private readonly logger = new Logger(RealtimeGateway.name);

  constructor(
    private readonly jwtService: JwtService,
    private readonly realtime: RealtimeService,
  ) {}

  afterInit(server: any) {
    this.realtime.attach(server);
    this.logger.log('Realtime gateway ready on /realtime');
  }

  async handleConnection(client: Socket) {
    try {
      const token = this.extractToken(client);
      if (!token) throw new Error('No token supplied');

      const payload: any = this.jwtService.verify(token);
      const userId = String(payload?.sub || payload?.userId || payload?.id || '');
      if (!userId) throw new Error('Token has no subject');

      client.data.userId = userId;
      client.data.role = payload?.role || '';
      await client.join(`user:${userId}`);
      client.emit('realtime:ready', { userId, role: client.data.role });
    } catch (error: any) {
      this.logger.warn(`rejected socket ${client.id}: ${error?.message || error}`);
      client.emit('unauthorized', { message: 'Invalid or missing token' });
      client.disconnect(true);
    }
  }

  handleDisconnect(client: Socket) {
    const userId = client.data?.userId;
    if (userId) this.logger.debug(`socket closed for ${userId}`);
  }

  /** Client-side liveness check; also keeps proxies from idling the connection out. */
  @SubscribeMessage('ping')
  onPing(@ConnectedSocket() client: Socket, @MessageBody() _body: any) {
    client.emit('pong', { at: Date.now() });
  }

  private extractToken(client: Socket): string | null {
    const auth: any = client.handshake?.auth || {};
    const headers: any = client.handshake?.headers || {};
    const query: any = client.handshake?.query || {};

    const header = typeof headers?.authorization === 'string' ? headers.authorization : '';
    const raw =
      (typeof auth?.token === 'string' && auth.token) ||
      (header.toLowerCase().startsWith('bearer ') ? header.slice(7) : undefined) ||
      (typeof query?.token === 'string' && query.token) ||
      this.tokenFromCookie(headers?.cookie) ||
      null;

    if (!raw) return null;
    const token = String(raw).replace(/^Bearer\s+/i, '').trim();
    return token.length ? token : null;
  }

  private tokenFromCookie(cookieHeader?: string): string | null {
    if (!cookieHeader) return null;
    for (const part of cookieHeader.split(';')) {
      const [name, ...rest] = part.trim().split('=');
      if (['token', 'access_token', 'errandr_token', 'errandr_vendor_token', 'errandr_dispatch_token', 'errandr_admin_token', 'jwt'].includes(name)) {
        const value = decodeURIComponent(rest.join('='));
        if (value) return value;
      }
    }
    return null;
  }
}
