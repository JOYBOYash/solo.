// Authorization header parsing kept separate so both HTTP and room code can
// share the exact same token rules.

import { ApiError } from './errors';
import { isMemberToken } from './crypto';

export function readToken(request: Request): string | null {
  const raw = request.headers.get('authorization');
  if (!raw) return null;
  if (raw.length > 200) {
    throw new ApiError(401, 'invalid_session', 'That room session is no longer valid.');
  }
  const match = /^Bearer\s+([A-Za-z0-9_-]{43})$/i.exec(raw);
  if (!match || !isMemberToken(match[1])) {
    throw new ApiError(401, 'invalid_session', 'That room session is no longer valid.');
  }
  return match[1];
}
