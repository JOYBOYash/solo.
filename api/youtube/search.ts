import { handleYouTubeSearch } from '../_lib/youtube-http';

export const config = { runtime: 'edge' };

export default function search(request: Request): Promise<Response> {
  return handleYouTubeSearch(request);
}
