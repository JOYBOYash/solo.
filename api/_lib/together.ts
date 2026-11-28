// HTTP routes for Listen Together.
//
//   POST /api/together/rooms                 create a room
//   POST /api/together/rooms/:code/join      join with a display name
//   GET  /api/together/rooms/:code           current room state
//   POST /api/together/rooms/:code/add       queue a YouTube video
//   POST /api/together/rooms/:code/control   host play/pause/skip
//   POST /api/together/rooms/:code/remove    remove an upcoming pick
//   POST /api/together/rooms/:code/leave     leave (and end when empty)
//
// Every mutation is same-origin, JSON-only and rate limited. Room identity is
// a random bearer token; the code alone is an invitation, not authority.

import { ApiError } from './errors';
import {
  assertMethod,
  assertSameOrigin,
  json,
  readJson,
  readToken,
  withApi,
} from './http';
import { guardGlobalRate, guardRoomPoll, guardRoomRate } from './limits';
import {
  addToRoom,
  controlRoom,
  createRoom,
  getRoomState,
  joinRoom,
  leaveRoom,
  removeFromRoom,
} from './rooms';

const CODE_PATTERN = /^[2-9A-HJ-NP-Z]{6}$/;

function pathSegments(request: Request): string[] {
  let pathname = '';
  try {
    pathname = new URL(request.url).pathname;
  } catch {
    throw new ApiError(404, 'not_found', 'Not found.');
  }
  const prefix = '/api/together/';
  if (!pathname.startsWith(prefix)) {
    throw new ApiError(404, 'not_found', 'Not found.');
  }
  return pathname
    .slice(prefix.length)
    .split('/')
    .filter(Boolean)
    .map((part) => {
      try {
        return decodeURIComponent(part);
      } catch {
        // Malformed percent-encoding is a bad request, never a 500.
        throw new ApiError(404, 'not_found', 'Not found.');
      }
    });
}

function routeCode(value: string | undefined): string {
  if (!value || !CODE_PATTERN.test(value.toUpperCase())) {
    throw new ApiError(400, 'invalid_code', 'That room code is not valid.');
  }
  return value.toUpperCase();
}

export async function handleTogether(request: Request): Promise<Response> {
  return withApi(request, async () => {
    assertSameOrigin(request);
    const segments = pathSegments(request);

    if (segments.length === 1 && segments[0] === 'rooms') {
      assertMethod(request, ['POST']);
      await guardRoomRate(request, 'room-create', 5, 600);
      await guardGlobalRate(request, 'room-create-global', 240, 3600);
      const body = await readJson(request, 2048);
      const session = await createRoom(request, body.name);
      return json(session, 201);
    }

    if (segments[0] !== 'rooms' || segments.length < 2) {
      throw new ApiError(404, 'not_found', 'Not found.');
    }

    const code = routeCode(segments[1]);
    const action = segments[2];

    if (!action) {
      assertMethod(request, ['GET']);
      await guardRoomPoll(request);
      const room = await getRoomState(request, code, readToken(request));
      return json({ room });
    }

    if (segments.length > 3) {
      throw new ApiError(404, 'not_found', 'Not found.');
    }

    assertMethod(request, ['POST']);

    if (action === 'join') {
      await guardRoomRate(request, 'room-join', 20, 600);
      await guardGlobalRate(request, 'room-join-global', 1200, 3600);
      const body = await readJson(request, 2048);
      const session = await joinRoom(request, code, body.name);
      return json(session, 201);
    }

    if (action === 'add') {
      await guardRoomRate(request, 'room-add', 30, 60);
      const body = await readJson(request, 2048);
      const room = await addToRoom(request, code, readToken(request), body.videoId);
      return json({ room }, 201);
    }

    if (action === 'control') {
      await guardRoomRate(request, 'room-control', 30, 60);
      const body = await readJson(request, 1024);
      const room = await controlRoom(request, code, readToken(request), body.action);
      return json({ room });
    }

    if (action === 'remove') {
      await guardRoomRate(request, 'room-remove', 20, 60);
      const body = await readJson(request, 1024);
      const room = await removeFromRoom(request, code, readToken(request), body.entryId);
      return json({ room });
    }

    if (action === 'leave') {
      await guardRoomRate(request, 'room-leave', 10, 60);
      await readJson(request, 1024);
      const result = await leaveRoom(request, code, readToken(request));
      return json(result);
    }

    throw new ApiError(404, 'not_found', 'Not found.');
  });
}
