import {handleSocial} from './social.mjs';
import {handleCommandCenter} from './command-center.mjs';
import {handleAssistant,assistantUsage} from './assistant.mjs';
import {validCalendarToken,handleCalendarFeed} from './calendar.mjs';
import { verifyAccess, validWriteRequest } from './auth.mjs';
import { handleApi } from './api.mjs';
// Static files carry no CRM data; allow the browser to reuse them so the
// desk feels instant after the first load. HTML stays no-store so a signed-in
// page can never linger in a shared browser. API responses stay no-store.
const CACHEABLE_ASSET = /\.(css|js|mjs|json|svg|ico|png|woff2?)(\?|$)/;
function secure(response, path = '', method = 'GET') {
    const headers = new Headers(response.headers);
    const cacheable = response.ok && (method === 'GET' || method === 'HEAD') && CACHEABLE_ASSET.test(path) && !path.endsWith('.json.html');
    headers.set('Cache-Control', cacheable ? 'public, max-age=3600, stale-while-revalidate=86400' : 'no-store');
    headers.set('X-Content-Type-Options', 'nosniff');
    headers.set('Referrer-Policy', 'no-referrer');
    headers.set('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; media-src 'self' blob:; frame-ancestors 'none'; form-action 'self'; base-uri 'none'");
    headers.set('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    return new Response(response.body, { status: response.status, headers });
}
export default {
    async fetch(request, env) {
        const path = new URL(request.url).pathname;
        const secureAll = (response) => secure(response, path, request.method);
        if (path === '/api/calendar.ics' && request.method === 'GET' && await validCalendarToken(request, env.DB)) {
            try {
                return secureAll(await handleCalendarFeed(request, env));
            }
            catch {
                return secureAll(Response.json({ error: 'The CRM could not complete this request. Please try again.' }, { status: 500 }));
            }
        }
        const identity=await verifyAccess(request,env);
        if (!identity)
            return secureAll(Response.json({ error: 'Sign-in required.' }, { status: 401 }));
        if (!['GET', 'HEAD', 'POST', 'PATCH'].includes(request.method))
            return secureAll(Response.json({ error: 'Method not allowed.' }, { status: 405 }));
        if (['POST', 'PATCH'].includes(request.method) && !validWriteRequest(request))
            return secureAll(Response.json({ error: 'Use the CRM form on this site.' }, { status: 403 }));
        try {
            if(path.startsWith('/api/social/'))return secureAll(await handleSocial(request,env,identity));
            if(path.startsWith('/api/command-center/'))return secureAll(await handleCommandCenter(request,env,identity));
            if(path==='/api/assistant'&&request.method==='POST')return secureAll(await handleAssistant(request,env));
            if(path==='/api/assistant/usage'&&request.method==='GET')return secureAll(Response.json(await assistantUsage(env)));
            if (['/api/voice/transcribe', '/api/tts', '/api/command/interpret', '/api/command/execute'].includes(path))
                return secureAll(Response.json({ error: 'Assistant and voice are not connected in the hosted demo.' }, { status: 503 }));
            if (path.startsWith('/api/'))
                return secureAll(await handleApi(request, env));
            if (!['GET', 'HEAD'].includes(request.method))
                return secureAll(new Response('Not found', { status: 404 }));
            return secureAll(await env.ASSETS.fetch(request));
        }
        catch {
            return secureAll(Response.json({ error: 'The CRM could not complete this request. Please try again.' }, { status: 500 }));
        }
    },
};
