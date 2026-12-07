const EventEmitter = require('events');
const crypto = require('crypto');
const WebSocket = require('ws');

const DISCORD_TOKEN_REGEX = /^(mfa\.[a-zA-Z0-9_-]{20,}|[a-zA-Z0-9_-]{24,28}\.[a-zA-Z0-9_-]{6}\.[a-zA-Z0-9_-]{27,})$/;

const SUPER_PROPERTIES = Buffer.from(JSON.stringify({
    os: 'Windows',
    browser: 'Discord Client',
    release_channel: 'stable',
    client_version: '1.0.9215',
    os_version: '10.0.22631',
    os_arch: 'x64',
    app_arch: 'x64',
    system_locale: 'en-US',
    browser_user_agent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) discord/1.0.9215 Chrome/138.0.7204.251 Electron/37.6.0 Safari/537.36',
    browser_version: '37.6.0',
    client_build_number: 380123,
    native_build_number: 60123,
    client_event_source: null
})).toString('base64');

function getHeaders(token) {
    return {
        'Authorization': token.trim(),
        'Content-Type': 'application/json',
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) discord/1.0.9215 Chrome/138.0.7204.251 Electron/37.6.0 Safari/537.36',
        'X-Super-Properties': SUPER_PROPERTIES,
        'X-Discord-Locale': 'en-US',
        'Accept-Language': 'en-US,en;q=0.9',
        'Origin': 'https://discord.com',
        'Referer': 'https://discord.com/channels/@me'
    };
}

const PRESET_GAMES = [
    { name: 'VALORANT', applicationId: '700136079562375258' },
    { name: 'League of Legends', applicationId: '401518684763586560' },
    { name: 'Minecraft', applicationId: '356875221078245376' },
    { name: 'Counter-Strike 2', applicationId: '1124565018886873128' },
    { name: 'Fortnite', applicationId: '432980957394370572' },
    { name: 'Grand Theft Auto V', applicationId: '382624125287399424' },
    { name: 'Roblox', applicationId: '363445589247131668' },
    { name: 'Apex Legends', applicationId: '544225461483061269' },
    { name: 'Genshin Impact', applicationId: '762434991303950386' },
    { name: 'Overwatch 2', applicationId: '356875570916753438' },
    { name: 'Cyberpunk 2077', applicationId: '785566651073396756' },
    { name: 'ELDEN RING', applicationId: '946091722680098876' }
];

const HYPESQUAD_HOUSES = {
    0: 'None (Removed)',
    1: 'Bravery',
    2: 'Brilliance',
    3: 'Balance'
};

class BadgeManager extends EventEmitter {
    constructor() {
        super();
        this.sessions = new Map(); // sessionId -> session state
    }

    getPresetGames() {
        return PRESET_GAMES;
    }

    async verifyUser(token) {
        const clean = String(token || '').trim();
        if (!DISCORD_TOKEN_REGEX.test(clean)) {
            throw new Error('Invalid Discord token format');
        }
        const res = await fetch('https://discord.com/api/v9/users/@me', {
            headers: getHeaders(clean),
            signal: AbortSignal.timeout(8000)
        });
        if (res.status === 401) {
            throw new Error('401 Unauthorized — Invalid or expired Discord token');
        }
        if (!res.ok) {
            throw new Error(`Discord API returned HTTP ${res.status}`);
        }
        return await res.json();
    }

    async setHypeSquad(token, houseId) {
        const house = parseInt(houseId, 10);
        if (![0, 1, 2, 3].includes(house)) {
            throw new Error('Invalid HypeSquad house (must be 0, 1, 2, or 3)');
        }

        const user = await this.verifyUser(token);
        const headers = getHeaders(token);

        const res = await fetch('https://discord.com/api/v9/hypesquad/online', {
            method: house === 0 ? 'DELETE' : 'POST',
            headers,
            body: house === 0 ? undefined : JSON.stringify({ house_id: house }),
            signal: AbortSignal.timeout(8000)
        });

        if (!res.ok && res.status !== 204) {
            let errText = '';
            try { errText = await res.text(); } catch (_) {}
            throw new Error(`Failed to update HypeSquad (HTTP ${res.status}): ${errText.slice(0, 100)}`);
        }

        return {
            success:  true,
            username: `@${user.username}`,
            houseId:  house,
            houseName: HYPESQUAD_HOUSES[house]
        };
    }

    async startGameSession({ token, clientId, games, durationMinutes = 30, cycleSeconds = 60 }) {
        const cleanToken = String(token || '').trim();
        const user = await this.verifyUser(cleanToken);

        const gameList = Array.isArray(games) && games.length > 0
            ? games.filter(g => g && g.name).slice(0, 20)
            : [PRESET_GAMES[0]];

        const mins = Math.max(1, Math.min(720, parseInt(durationMinutes, 10) || 30));
        const cycleMs = Math.max(15, Math.min(600, parseInt(cycleSeconds, 10) || 60)) * 1000;

        // Stop any existing session for this same user+client to avoid duplicate gateways
        for (const [id, existing] of this.sessions.entries()) {
            if (existing.userId === user.id && existing.clientId === (clientId || 'anon')) {
                this.stopSession(id, 'Replaced by new BadgeMaxxer session');
            }
        }

        const sessionId = 'badge_' + crypto.randomUUID().replace(/-/g, '').substring(0, 8);
        const session = {
            sessionId,
            clientId:        clientId || 'anon',
            userId:          user.id,
            username:        `@${user.username}`,
            displayName:     user.global_name || user.username,
            games:           gameList,
            currentGameIdx:  0,
            currentGame:     gameList[0].name,
            durationMinutes: mins,
            startedAt:       Date.now(),
            endsAt:          Date.now() + mins * 60 * 1000,
            status:          'CONNECTING',
            ws:              null,
            heartbeatTimer:  null,
            cycleTimer:      null,
            endTimer:        null,
            tickTimer:       null
        };

        this.sessions.set(sessionId, session);
        this._connectGateway(session, cleanToken, cycleMs);
        this.emit('badge_update', this.getClientSessions(session.clientId));

        return this.getPublicSession(session);
    }

    _connectGateway(session, token, cycleMs) {
        const gw = new WebSocket('wss://gateway.discord.gg/?v=10&encoding=json');
        session.ws = gw;

        let seq = null;

        const sendPresence = (game) => {
            if (gw.readyState !== WebSocket.OPEN) return;
            const activity = {
                name:       game.name,
                type:       0, // Playing
                timestamps: { start: Date.now() }
            };
            if (game.applicationId) {
                activity.application_id = String(game.applicationId);
            }
            gw.send(JSON.stringify({
                op: 3,
                d: {
                    since:      null,
                    activities: [activity],
                    status:     'online',
                    afk:        false
                }
            }));
        };

        gw.on('message', (raw) => {
            let msg;
            try { msg = JSON.parse(raw.toString()); } catch { return; }
            if (msg.s !== null && msg.s !== undefined) seq = msg.s;

            if (msg.op === 10 && msg.d?.heartbeat_interval) {
                // Hello — start heartbeat & send Identify
                if (session.heartbeatTimer) clearInterval(session.heartbeatTimer);
                session.heartbeatTimer = setInterval(() => {
                    if (gw.readyState === WebSocket.OPEN) {
                        gw.send(JSON.stringify({ op: 1, d: seq }));
                    }
                }, msg.d.heartbeat_interval);

                const firstGame = session.games[0];
                const firstActivity = {
                    name:       firstGame.name,
                    type:       0,
                    timestamps: { start: session.startedAt }
                };
                if (firstGame.applicationId) {
                    firstActivity.application_id = String(firstGame.applicationId);
                }

                gw.send(JSON.stringify({
                    op: 2,
                    d: {
                        token,
                        intents: 0,
                        properties: {
                            os:      'Windows',
                            browser: 'Discord Client',
                            device:  ''
                        },
                        presence: {
                            status:     'online',
                            afk:        false,
                            since:      null,
                            activities: [firstActivity]
                        }
                    }
                }));
            } else if (msg.t === 'READY') {
                session.status = 'ACTIVE';
                this.emit('badge_update', this.getClientSessions(session.clientId));

                if (session.games.length > 1) {
                    session.cycleTimer = setInterval(() => {
                        session.currentGameIdx = (session.currentGameIdx + 1) % session.games.length;
                        const nextGame = session.games[session.currentGameIdx];
                        session.currentGame = nextGame.name;
                        sendPresence(nextGame);
                        this.emit('badge_update', this.getClientSessions(session.clientId));
                    }, cycleMs);
                }

                session.tickTimer = setInterval(() => {
                    if (this.sessions.has(session.sessionId)) {
                        this.emit('badge_update', this.getClientSessions(session.clientId));
                    }
                }, 5000);

                const remainingMs = Math.max(1000, session.endsAt - Date.now());
                session.endTimer = setTimeout(() => {
                    this.stopSession(session.sessionId, 'Completed duration');
                }, remainingMs);
            }
        });

        gw.on('close', (code) => {
            if (this.sessions.has(session.sessionId)) {
                this.stopSession(session.sessionId, code === 4004 ? 'Authentication failed' : 'Gateway closed');
            }
        });

        gw.on('error', () => {
            if (this.sessions.has(session.sessionId)) {
                this.stopSession(session.sessionId, 'Gateway connection error');
            }
        });
    }

    stopSession(sessionId, reason = 'Stopped by user') {
        const session = this.sessions.get(sessionId);
        if (!session) return false;

        if (session.heartbeatTimer) clearInterval(session.heartbeatTimer);
        if (session.cycleTimer)     clearInterval(session.cycleTimer);
        if (session.tickTimer)      clearInterval(session.tickTimer);
        if (session.endTimer)       clearTimeout(session.endTimer);

        if (session.ws) {
            try { session.ws.close(1000); } catch (_) {}
        }

        const clientId = session.clientId;
        this.sessions.delete(sessionId);
        this.emit('badge_update', this.getClientSessions(clientId));
        this.emit('badge_stopped', { sessionId, clientId, reason });
        return true;
    }

    stopAll() {
        for (const id of [...this.sessions.keys()]) {
            this.stopSession(id, 'Server shutdown');
        }
    }

    getPublicSession(s) {
        const now = Date.now();
        return {
            sessionId:       s.sessionId,
            username:        s.username,
            displayName:     s.displayName,
            currentGame:     s.currentGame,
            totalGames:      s.games.length,
            status:          s.status,
            elapsedSec:      Math.floor((now - s.startedAt) / 1000),
            remainingSec:    Math.max(0, Math.floor((s.endsAt - now) / 1000)),
            durationMinutes: s.durationMinutes
        };
    }

    getClientSessions(clientId) {
        const list = [];
        for (const s of this.sessions.values()) {
            if (!clientId || s.clientId === clientId) {
                list.push(this.getPublicSession(s));
            }
        }
        return list;
    }
}

module.exports = BadgeManager;
