/* Workers 版入口：/api/* 走论坛后端（复用 Pages Functions 的实现），其余走静态资源。
 * 用于 wrangler deploy 直接接管 serverpark.top，不依赖 Pages 自定义域名。 */
import { onRequest } from '../functions/api/[[path]].js';

export default {
  async fetch(request, env, ctx) {
    if (new URL(request.url).pathname.startsWith('/api/')) {
      return onRequest({ request, env, ctx });
    }
    return env.ASSETS.fetch(request);
  },
};
