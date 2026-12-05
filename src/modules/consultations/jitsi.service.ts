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

  private get apiKey() {
    return process.env.JITSI_API_KEY || '';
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
          room,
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
        { algorithm: 'RS256', header: { kid: `${this.apiKey}/${this.appId}` } as any },
      );

      return `https://8x8.vc/${this.appId}/${room}?jwt=${token}`;
    } catch (error: any) {
      this.logger.warn(`Could not sign a Jitsi token: ${error?.message || error}`);
      return null;
    }
  }
}
