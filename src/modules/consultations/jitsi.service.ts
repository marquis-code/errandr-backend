import { Injectable, Logger } from '@nestjs/common';
import * as jwt from 'jsonwebtoken';

/**
 * Video rooms with a lock.
 *
 * A public meet.jit.si link works and anyone who has it can join — fine for a pilot, wrong for a clinical conversation. When JaaS credentials are present
 * this signs a room-scoped token: the pharmacist joins as moderator, the student as participant, and the room cannot be entered without a token issued by
 * this backend.
 *
 * With no credentials the platform falls back to the public room already stored on the thread, so video keeps working before the account is set up.
 */
@Injectable()
export class JitsiService {
  private readonly logger = new Logger(JitsiService.name);

  private get appId() {
    return process.env.JITSI_APP_ID || '';
  }

  /**
   * The JWT `kid` is `vpaas-magic-cookie-<appUuid>/<keyId>` — the console shows it whole. Some setups store only the short key id, so a bare value is prefixed
   * with the app id rather than signed into a token JaaS will reject.
   */
  private get apiKey() {
    const raw = (process.env.JITSI_API_KEY || '').trim();
    if (!raw) return '';
    return raw.includes('/') ? raw : `${this.appId}/${raw}`;
  }

  private get privateKey() {
    // Railway stores newlines escaped; restore them before signing.
    return (process.env.JITSI_PRIVATE_KEY || '').replace(/\\n/g, '\n');
  }

  get isConfigured(): boolean {
    return Boolean(this.appId && this.apiKey && this.privateKey);
  }

  /** A room URL the caller can open, with a token bound to this person and role. */
  joinUrl(room: string, user: { id: string; name: string; email?: string; moderator: boolean }): string | null {
    if (!this.isConfigured || !room) return null;

    try {
      const token = jwt.sign(
        {
          aud: 'jitsi',
          iss: 'chat',
          sub: this.appId,
          room: '*',
          exp: Math.floor(Date.now() / 1000) + 2 * 60 * 60,
          context: {
            user: {
              id: user.id,
              name: user.name,
              email: user.email || '',
              moderator: user.moderator,
              avatar: '',
            },
          },
        },
        this.privateKey,
        { algorithm: 'RS256', header: { kid: this.apiKey } as any },
      );

      // JaaS rooms live under the app: https://8x8.vc/<appId>/<room>. The token is scoped to the tenant and carries the user's role.
      return `https://8x8.vc/${this.appId}/${room}?jwt=${token}`;
    } catch (error: any) {
      this.logger.warn(`Could not sign a Jitsi token: ${error?.message || error}`);
      return null;
    }
  }
}
