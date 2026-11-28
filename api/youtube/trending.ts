import { handleYouTubeTrending } from '../_lib/youtube-http';

export const config = { runtime: 'edge' };

export default function trending(request: Request): Promise<Response> {
  return handleYouTubeTrending(request);
}
