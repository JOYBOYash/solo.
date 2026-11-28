import { handleTogether } from '../_lib/together';

export const config = { runtime: 'edge' };

export default function together(request: Request): Promise<Response> {
  return handleTogether(request);
}
