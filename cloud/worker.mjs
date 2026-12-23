import {handleSocial} from './social.mjs';
import {handleCommandCenter} from './command-center.mjs';
import {handleAssistant,assistantUsage} from './assistant.mjs';
import {validCalendarToken,handleCalendarFeed} from './calendar.mjs';
import { verifyAccess, validWriteRequest } from './auth.mjs';
import { handleApi } from './api.mjs';
const CACHEABLE_ASSET = /\.(?:css|js|mjs|svg|webp|json|png|woff2)$/i;
function secure(response, cacheStatic = false) {
    const headers = new Headers(response.headers);
    if (cacheStatic && response.status === 200) {
        headers.set('Cache-Control', 'private, max-age=300, must-revalidate');
        headers.set('Vary', 'Cookie, Cf-Access-Jwt-Assertion');
    } else {
        headers.set('Cache-Control', 'no-store');
    }
    headers.set('X-Content-Type-Options', 'nosniff');
    headers.set('Referrer-Policy', 'no-referrer');
    headers.set('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; media-src 'self' blob:; frame-ancestors 'none'; form-action 'self'; base-uri 'none'");
    headers.set('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    return new Response(response.body, { status: response.status, headers });
}
export default {
    async fetch(request, env) {
        const path = new URL(request.url).pathname;
        if (path === '/api/calendar.ics' && request.method === 'GET' && await validCalendarToken(request, env.DB)) {
            try {
                return secure(await handleCalendarFeed(request, env));
            }
            catch {
                return secure(Response.json({ error: 'The CRM could not complete this request. Please try again.' }, { status: 500 }));
            }
        }
        const identity=await verifyAccess(request,env);
        if (!identity)
            return secure(Response.json({ error: 'Sign-in required.' }, { status: 401 }));
        if (!['GET', 'HEAD', 'POST', 'PATCH'].includes(request.method))
            return secure(Response.json({ error: 'Method not allowed.' }, { status: 405 }));
        if (['POST', 'PATCH'].includes(request.method) && !validWriteRequest(request))
            return secure(Response.json({ error: 'Use the CRM form on this site.' }, { status: 403 }));
        try {
            if(path.startsWith('/api/social/'))return secure(await handleSocial(request,env,identity));
            if(path.startsWith('/api/command-center/'))return secure(await handleCommandCenter(request,env,identity));
            if(path==='/api/assistant'&&request.method==='POST')return secure(await handleAssistant(request,env));
            if(path==='/api/assistant/usage'&&request.method==='GET')return secure(Response.json(await assistantUsage(env)));
            if (['/api/voice/transcribe', '/api/tts', '/api/command/interpret', '/api/command/execute'].includes(path))
                return secure(Response.json({ error: 'Assistant and voice are not connected in the hosted demo.' }, { status: 503 }));
            if (path.startsWith('/api/'))
                return secure(await handleApi(request, env));
            if (!['GET', 'HEAD'].includes(request.method))
                return secure(new Response('Not found', { status: 404 }));
            return secure(await env.ASSETS.fetch(request), CACHEABLE_ASSET.test(path));
        }
        catch {
            return secure(Response.json({ error: 'The CRM could not complete this request. Please try again.' }, { status: 500 }));
        }
    },
};
