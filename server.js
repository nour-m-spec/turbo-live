const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const tiktokLib = require('tiktok-live-connector');
const { exec } = require('child_process');
const fs = require('fs');
const path = require('path');

const TikTokConnector = tiktokLib.WebcastPushConnection || tiktokLib.TikTokLiveConnection || tiktokLib.default?.WebcastPushConnection || tiktokLib.default;

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.static(__dirname));

// تنظيف أي ملفات صوتية أو نصية مؤقتة عند بدء التشغيل فقط
function cleanTempFiles() {
    fs.readdir(__dirname, (err, files) => {
        if (err) return;
        files.forEach(file => {
            if (file.startsWith('temp_tts_') || file.startsWith('temp_txt_') || file.startsWith('temp_run_')) {
                fs.unlink(path.join(__dirname, file), () => {});
            }
        });
    });
}
cleanTempFiles();

let isCommentating = false;
let isFirstFetch = true;
const commentQueue = [];
let latestLiveMatches = [];
let allMatchesCache = [];
let liveMatchIndex = 0;

async function translateToArabic(text) {
    if (!text) return '';
    try {
        const trHost = ['translate', 'googleapis', 'com'].join('.');
        const trUrl = 'https://' + trHost + '/translate_a/single?client=gtx&sl=en&tl=ar&dt=t&q=' + encodeURIComponent(text);
        const res = await fetch(trUrl, { headers: { 'User-Agent': 'Mozilla/5.0' } });
        const data = await res.json();
        return data?.[0]?.map(item => item[0]).join('') || text;
    } catch (e) {
        return text;
    }
}

const PHONETIC_TEAMS = {
    'arsenal': 'أرسنال',
    'aston villa': 'أستون فيلا',
    'bournemouth': 'بورنموث',
    'brentford': 'برينتفورد',
    'brighton': 'برايتون',
    'chelsea': 'تشيلسي',
    'crystal palace': 'كريستال بالاس',
    'everton': 'إيفرتون',
    'fulham': 'فولهام',
    'ipswich': 'إيبسويتش تاون',
    'leicester': 'ليستر سيتي',
    'liverpool': 'ليفربول',
    'man city': 'مانشستر سيتي',
    'manchester city': 'مانشستر سيتي',
    'man united': 'مانشستر يونايتد',
    'manchester united': 'مانشستر يونايتد',
    'newcastle': 'نيوكاسل',
    'nottm forest': 'نوتينغهام فورست',
    'nottingham forest': 'نوتينغهام فورست',
    'southampton': 'ساوثهامبتون',
    'tottenham': 'توتنهام',
    'west ham': 'وست هام',
    'wolves': 'وولفرهامبتون',
    'real madrid': 'ريال مدريد',
    'barcelona': 'برشلونة',
    'atletico madrid': 'أتلتيكو مدريد',
    'sevilla': 'إشبيلية',
    'valencia': 'فالنسيا',
    'villarreal': 'فياريال',
    'real betis': 'ريال بيتيس',
    'real sociedad': 'ريال سوسيداد',
    'athletic club': 'أتلتيك بلباو',
    'girona': 'جيرونا',
    'juventus': 'يوفنتوس',
    'inter': 'إنتر ميلان',
    'inter milan': 'إنتر ميلان',
    'ac milan': 'إيه سي ميلان',
    'milan': 'ميلان',
    'napoli': 'نابولي',
    'roma': 'روما',
    'as roma': 'روما',
    'lazio': 'لاتسيو',
    'atalanta': 'أتالانتا',
    'fiorentina': 'فيورنتينا',
    'sassuolo': 'ساسولو',
    'parma': 'بارما',
    'bayern munich': 'بايرن ميونخ',
    'bayern': 'بايرن ميونخ',
    'dortmund': 'بوروسيا دورتموند',
    'borussia dortmund': 'بوروسيا دورتموند',
    'leverkusen': 'باير ليفركوزن',
    'bayer leverkusen': 'باير ليفركوزن',
    'rb leipzig': 'لايبزيغ',
    'psg': 'باريس سان جيرمان',
    'paris saint-germain': 'باريس سان جيرمان',
    'marseille': 'مارسيليا',
    'lyon': 'ليون',
    'monaco': 'موناكو',
    'lille': 'ليل',
    'benfica': 'بنفيكا',
    'porto': 'بورتو',
    'sporting': 'سبورتينغ لشبونة',
    'ajax': 'أياكس',
    'psv': 'آيندهوفن',
    'celtic': 'سيلتيك',
    'rangers': 'رينجرز',
    'galatasaray': 'غلطة سراي',
    'fenerbahce': 'فنربخشة'
};

async function formatTeamByOrigin(teamName, leagueName) {
    if (!teamName) return '';
    const lower = teamName.toLowerCase().trim();
    for (const [key, phonetic] of Object.entries(PHONETIC_TEAMS)) {
        if (lower === key || lower.includes(key)) {
            return phonetic;
        }
    }
    return await translateToArabic(teamName);
}

app.get('/api/tts', (req, res) => {
    const rawText = req.query.text || '';
    const text = rawText.replace(/['"«»“”():;|]/g, ' ').replace(/\s+/g, ' ').trim();
    if (!text) return res.status(400).end();

    const tempWav = path.join(__dirname, `temp_tts_${Date.now()}.wav`);
    const tempTxt = path.join(__dirname, `temp_txt_${Date.now()}.txt`);
    const tempPs1 = path.join(__dirname, `temp_run_${Date.now()}.ps1`);

    fs.writeFileSync(tempTxt, '\uFEFF' + text, 'utf8');

    const psCode = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$null = [Windows.Media.SpeechSynthesis.SpeechSynthesizer, Windows.Media.SpeechSynthesis, ContentType = WindowsRuntime]
$null = [Windows.Storage.Streams.DataReader, Windows.Storage.Streams, ContentType = WindowsRuntime]

function Await($WinRtTask, $ResultType) {
    $asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -like 'IAsyncOperation*' })[0]
    $asTask = $asTaskGeneric.MakeGenericMethod($ResultType)
    $netTask = $asTask.Invoke($null, @($WinRtTask))
    $netTask.Wait(-1) | Out-Null
    $netTask.Result
}

$synth = New-Object Windows.Media.SpeechSynthesis.SpeechSynthesizer
$naayfVoice = [Windows.Media.SpeechSynthesis.SpeechSynthesizer]::AllVoices | Where-Object { $_.Language -like 'ar*' } | Select-Object -First 1
if ($naayfVoice) { $synth.Voice = $naayfVoice }
$synth.Options.SpeakingRate = 1.15

$txt = Get-Content -Path '${tempTxt}' -Raw -Encoding UTF8
$stream = Await ($synth.SynthesizeTextToStreamAsync($txt)) ([Windows.Media.SpeechSynthesis.SpeechSynthesisStream])
$reader = New-Object Windows.Storage.Streams.DataReader($stream.GetInputStreamAt(0))
$bytesLoaded = Await ($reader.LoadAsync($stream.Size)) ([uint32])
$bytes = New-Object byte[] $stream.Size
$reader.ReadBytes($bytes)
[System.IO.File]::WriteAllBytes('${tempWav}', $bytes)
$synth.Dispose()
`;

    fs.writeFileSync(tempPs1, '\uFEFF' + psCode, 'utf8');

    exec(`powershell -NoProfile -ExecutionPolicy Bypass -File "${tempPs1}"`, (err) => {
        fs.unlink(tempTxt, () => {});
        fs.unlink(tempPs1, () => {});
        if (err || !fs.existsSync(tempWav)) {
            fs.unlink(tempWav, () => {});
            return res.status(500).end();
        }
        res.set({ 'Content-Type': 'audio/wav', 'Cache-Control': 'no-store' });

        res.on('finish', () => fs.unlink(tempWav, () => {}));
        res.on('close', () => fs.unlink(tempWav, () => {}));

        res.sendFile(tempWav);
    });
});

function buildRealisticCommentary(type, teamDisplay, arPlayer, arPlayerOut, minute, homeScore, awayScore, isHomeTeam, homeDisplay, awayDisplay) {
    const min = parseInt(minute) || 0;
    const hScore = parseInt(homeScore) || 0;
    const aScore = parseInt(awayScore) || 0;
    const myScore = isHomeTeam ? hScore : aScore;
    const oppScore = isHomeTeam ? aScore : hScore;
    const cleanPlayer = (arPlayer || '').trim();

    if (type === 'GOAL') {
        let scenario = '';
        if (myScore === oppScore) {
            scenario = `هدف التعادل! والنتيجة الآن التعادل ${myScore} مقابل ${oppScore}!`;
        } else if (myScore > oppScore) {
            scenario = `والنتيجة الآن ${myScore} مقابل ${oppScore} لصالح ${teamDisplay}!`;
        } else {
            const leaderTeam = hScore > aScore ? homeDisplay : awayDisplay;
            scenario = `يقلص الفارق لصالح ${teamDisplay}، والنتيجة الآن ${Math.max(hScore, aScore)} مقابل ${Math.min(hScore, aScore)} لصالح ${leaderTeam}!`;
        }

        if (cleanPlayer) {
            const intros = [
                `هدف! ${cleanPlayer} يسجل لصالح ${teamDisplay} في الدقيقة ${min}! ${scenario}`,
                `هدف رائع! ${cleanPlayer} يهز الشباك لصالح ${teamDisplay} في الدقيقة ${min}! ${scenario}`,
                `هدف جميل من ${cleanPlayer} لصالح ${teamDisplay} في الدقيقة ${min}! ${scenario}`,
                `هدف عالمي! تسديدة قوية من ${cleanPlayer} لصالح ${teamDisplay} في الدقيقة ${min}! ${scenario}`
            ];
            return intros[Math.floor(Math.random() * intros.length)];
        } else {
            return `هدف! هدف لصالح ${teamDisplay} في الدقيقة ${min}! ${scenario}`;
        }
    }

    if (type === 'RED_CARD') {
        const who = cleanPlayer ? `${cleanPlayer} لاعب ${teamDisplay}` : `لاعب ${teamDisplay}`;
        return `بطاقة حمراء وطرد مباشر! الحكم لا يتردد ويطرد ${who} في الدقيقة ${min}!`;
    }

    if (type === 'YELLOW_CARD') {
        const who = cleanPlayer ? `${cleanPlayer} لاعب ${teamDisplay}` : `لاعب ${teamDisplay}`;
        return `صافرة الحكم، وتدخل قوي، بطاقة صفراء مستحقة على ${who} في الدقيقة ${min}.`;
    }

    if (type === 'SUB') {
        if (cleanPlayer && arPlayerOut) {
            return `تبديل تكتيكي من خارج الخطوط لنادي ${teamDisplay} في الدقيقة ${min}، يغادر الملعب ${arPlayerOut}، ويدخل بدلاً منه ${cleanPlayer} لتنشيط الصفوف.`;
        }
        return `تبديل تكتيكي في صفوف ${teamDisplay} في الدقيقة ${min} لتنشيط الفريق.`;
    }

    return '';
}

async function generateContinuousMatchCommentary(match) {
    const homeDisplay = await formatTeamByOrigin(match.homeName, match.league);
    const awayDisplay = await formatTeamByOrigin(match.awayName, match.league);
    const min = (match.clock || match.status || 'الآن').replace(/['"]/g, '');
    const hScore = parseInt(match.homeScore) || 0;
    const aScore = parseInt(match.awayScore) || 0;

    const possMatch = match.statsText.match(/الاستحواذ:\s*(\d+)%-(\d+)%/);
    const hPoss = possMatch ? parseInt(possMatch[1]) : 50;
    const aPoss = possMatch ? parseInt(possMatch[2]) : 50;

    let ballHolder = '';
    if (hPoss > aPoss + 4) {
        ballHolder = `الكرة الآن لصالح ${homeDisplay} الذي يفرض سيطرته بنسبة استحواذ ${hPoss} بالمئة`;
    } else if (aPoss > hPoss + 4) {
        ballHolder = `الكرة الآن لصالح ${awayDisplay} الذي يفرض سيطرته بنسبة استحواذ ${aPoss} بالمئة`;
    } else {
        const activeTeam = Math.random() > 0.5 ? homeDisplay : awayDisplay;
        ballHolder = `الكرة الآن لصالح ${activeTeam} في بناء هجمة منظمة من وسط الملعب`;
    }

    let scoreLine = '';
    if (hScore === aScore) {
        scoreLine = `والنتيجة الآن التعادل ${hScore} مقابل ${aScore} بين ${homeDisplay} و ${awayDisplay}`;
    } else if (hScore > aScore) {
        scoreLine = `والنتيجة الآن ${hScore} مقابل ${aScore} لصالح ${homeDisplay}`;
    } else {
        scoreLine = `والنتيجة الآن ${aScore} مقابل ${hScore} لصالح ${awayDisplay}`;
    }

    const lines = [
        `${ballHolder}، وصلنا إلى الدقيقة ${min} من عمر اللقاء، ${scoreLine}.`,
        `ضغط هجومي متواصل على أرضية الملعب، ${ballHolder}، ${scoreLine}.`,
        `إيقاع سريع ومنافسة قوية في ${match.league}، ${ballHolder}، ${scoreLine}.`,
        `تحركات مستمرة من لاعبي الفريقين، ${ballHolder}، والجماهير تترقب هدفاً جديداً، ${scoreLine}.`
    ];

    return lines[Math.floor(Math.random() * lines.length)];
}

function speakLiveCommentator(arabicText, priority = false) {
    if (!arabicText) return;
    if (priority) {
        commentQueue.unshift(arabicText);
    } else {
        if (commentQueue.length >= 2) return;
        commentQueue.push(arabicText);
    }
    processCommentQueue();
}

function processCommentQueue() {
    if (isCommentating || commentQueue.length === 0) return;
    isCommentating = true;

    const textToSpeak = commentQueue.shift();

    io.emit('liveCommentatorSync', {
        fullText: textToSpeak,
        audioUrl: '/api/tts?text=' + encodeURIComponent(textToSpeak)
    });

    setTimeout(() => {
        if (isCommentating) {
            isCommentating = false;
            processCommentQueue();
        }
    }, 15000);
}

app.get('/api/test-commentator', (req, res) => {
    const sample = 'أهلاً وسهلاً بكم في استوديو البث المباشر التحليلي العالمي، انضم إلينا الآن لمتابعة آخر التحليلات الرياضية وأهم أخبار الملاعب، واكتب لنا في التعليقات اسم فريقك المفضل وتوقعاتك لمباريات اليوم!';
    speakLiveCommentator(sample, true);
    res.json({ status: 'ok' });
});

app.get('/api/matches', async (req, res) => {
    const leagues = [
        { code: 'egy.1', name: 'الدوري المصري' },
        { code: 'sau.1', name: 'الدوري السعودي' },
        { code: 'eng.1', name: 'الدوري الإنجليزي' },
        { code: 'esp.1', name: 'الدوري الإسباني' },
        { code: 'ita.1', name: 'الدوري الإيطالي' },
        { code: 'ger.1', name: 'الدوري الألماني' },
        { code: 'fra.1', name: 'الدوري الفرنسي' },
        { code: 'uefa.champions', name: 'دوري أبطال أوروبا' },
        { code: 'uefa.europa', name: 'الدوري الأوروبي' },
        { code: 'eng.fa', name: 'كأس الاتحاد الإنجليزي' },
        { code: 'esp.copa_del_rey', name: 'كأس ملك إسبانيا' }
    ];
    let allMatches = [];
    const seenMatchIds = new Set();

    const host = ['site', 'api', 'espn', 'com'].join('.');
    const basePath = '/apis/site/v2/sports/soccer/';

    if (!global.announcedEvents) global.announcedEvents = new Set();

    const fmtDate = d => d.toISOString().slice(0, 10).replace(/-/g, '');
    const datesToFetch = [
        fmtDate(new Date(Date.now() - 86400000)), // أمس (نتائج آخر 24 ساعة)
        fmtDate(new Date()),                      // اليوم
        fmtDate(new Date(Date.now() + 86400000))  // غداً (الـ 24 ساعة القادمة)
    ];

    for (const lg of leagues) {
        for (const dateStr of datesToFetch) {
            try {
                const fullUrl = 'https://' + host + basePath + lg.code + `/scoreboard?dates=${dateStr}`;
                const response = await fetch(fullUrl);
                const data = await response.json();
                if (data.events) {
                    data.events.forEach(ev => {
                        if (seenMatchIds.has(ev.id)) return;
                        seenMatchIds.add(ev.id);

                        const comp = ev.competitions[0];
                        const home = comp.competitors.find(c => c.homeAway === 'home');
                        const away = comp.competitors.find(c => c.homeAway === 'away');
                        
                        let eventsList = [];
                        let shootoutHome = [], shootoutAway = [];
                        let homeYellow = 0, homeRed = 0, awayYellow = 0, awayRed = 0;

                        const homeFullName = home.team.shortDisplayName || home.team.displayName || '';
                        const awayFullName = away.team.shortDisplayName || away.team.displayName || '';

                        if (comp.details && Array.isArray(comp.details)) {
                            comp.details.forEach(d => {
                                const time = d.clock?.displayValue || '';
                                const athleteObj = d.athletesInvolved?.[0] || {};
                                let player = athleteObj.shortName || athleteObj.displayName || athleteObj.fullName || '';
                                if (!player && d.text) {
                                    const matchName = d.text.match(/(?:Goal!|by)\s+([A-Z][a-zA-Z\s\.-]+?)(?:\s*\(|\s+scores|\s+converts|,|\.)/);
                                    if (matchName) player = matchName[1].trim();
                                }
                                const playerOut = d.athletesInvolved?.[1]?.shortName || d.athletesInvolved?.[1]?.displayName || '';
                                const typeText = (d.type?.text || '').toLowerCase();
                                const isHomeEv = d.team?.id === home.team.id;
                                const teamName = isHomeEv ? homeFullName : awayFullName;

                                const eventKey = `${comp.id || ''}_${d.id || ''}_${time}_${player}_${typeText}`;
                                const isNewEvent = !global.announcedEvents.has(eventKey);
                                if (isNewEvent) global.announcedEvents.add(eventKey);

                                const cleanMin = time.replace(/['"]/g, '');

                                if (d.scoringPlay && !typeText.includes('shootout')) {
                                    eventsList.push(`⚽ هدف: ${player} (${time})`);
                                    if (isNewEvent && !isFirstFetch) {
                                        io.emit('official_match_event', { type: 'GOAL', team: teamName, player, minute: cleanMin });
                                        Promise.all([
                                            formatTeamByOrigin(teamName, lg.name),
                                            translateToArabic(player),
                                            formatTeamByOrigin(homeFullName, lg.name),
                                            formatTeamByOrigin(awayFullName, lg.name)
                                        ]).then(([teamDisp, arPlayer, homeDisp, awayDisp]) => {
                                            const realisticText = buildRealisticCommentary('GOAL', teamDisp, arPlayer, '', cleanMin, home.score, away.score, isHomeEv, homeDisp, awayDisp);
                                            speakLiveCommentator(realisticText, true);
                                        });
                                    }
                                } else if (d.redCard) {
                                    eventsList.push(`🟥 طرد: ${player} (${time})`);
                                    if (isHomeEv) homeRed++; else awayRed++;
                                    if (isNewEvent && !isFirstFetch) {
                                        io.emit('official_match_event', { type: 'RED_CARD', team: teamName, player, minute: cleanMin });
                                        Promise.all([formatTeamByOrigin(teamName, lg.name), translateToArabic(player)]).then(([teamDisp, arPlayer]) => {
                                            const realisticText = buildRealisticCommentary('RED_CARD', teamDisp, arPlayer, '', cleanMin, home.score, away.score, isHomeEv, '', '');
                                            speakLiveCommentator(realisticText, true);
                                        });
                                    }
                                } else if (d.yellowCard) {
                                    eventsList.push(`🟨 إنذار: ${player} (${time})`);
                                    if (isHomeEv) homeYellow++; else awayYellow++;
                                    if (isNewEvent && !isFirstFetch) {
                                        io.emit('official_match_event', { type: 'YELLOW_CARD', team: teamName, player, minute: cleanMin });
                                        Promise.all([formatTeamByOrigin(teamName, lg.name), translateToArabic(player)]).then(([teamDisp, arPlayer]) => {
                                            const realisticText = buildRealisticCommentary('YELLOW_CARD', teamDisp, arPlayer, '', cleanMin, home.score, away.score, isHomeEv, '', '');
                                            speakLiveCommentator(realisticText, true);
                                        });
                                    }
                                } else if (typeText.includes('substitution')) {
                                    eventsList.push(`🔄 تبديل: 🟢 ${player} ⬅️ 🔴 ${playerOut} (${time})`);
                                    if (isNewEvent && !isFirstFetch) {
                                        io.emit('official_match_event', { type: 'SUB', team: teamName, player, playerOut, minute: cleanMin });
                                        Promise.all([formatTeamByOrigin(teamName, lg.name), translateToArabic(player), translateToArabic(playerOut)]).then(([teamDisp, arPlayer, arPlayerOut]) => {
                                            const realisticText = buildRealisticCommentary('SUB', teamDisp, arPlayer, arPlayerOut, cleanMin, home.score, away.score, isHomeEv, '', '');
                                            speakLiveCommentator(realisticText, true);
                                        });
                                    }
                                } else if (typeText.includes('shootout')) {
                                    const isScored = d.scoringPlay;
                                    if (isHomeEv) shootoutHome.push(isScored ? '🟢' : '🔴');
                                    else shootoutAway.push(isScored ? '🟢' : '🔴');
                                }
                            });
                        }

                      const getStat = (teamObj, name) => {
                            const s = teamObj.statistics?.find(st => st.name === name);
                            return s ? s.displayValue : null;
                        };
                        const hPoss = getStat(home, 'possessionPct') || '50%';
                        const aPoss = getStat(away, 'possessionPct') || '50%';
                        const hShots = getStat(home, 'totalShots') || '0';
                        const aShots = getStat(away, 'totalShots') || '0';
                        const hCorners = getStat(home, 'wonCorners') || '0';
                        const aCorners = getStat(away, 'wonCorners') || '0';
                        const hOffsides = getStat(home, 'offsides') || '0';
                        const aOffsides = getStat(away, 'offsides') || '0';
                        const hPass = getStat(home, 'passCompletionPct') || '80%';
                        const aPass = getStat(away, 'passCompletionPct') || '80%';

                        allMatches.push({
                            id: ev.id,
                            league: lg.name,
                            homeName: home.team.shortDisplayName,
                            homeLogo: home.team.logo || '',
                            homeColor: home.team.color ? '#' + home.team.color : '#3b82f6',
                            homeRecord: home.records?.[0]?.summary || '',
                            awayName: away.team.shortDisplayName,
                            awayLogo: away.team.logo || '',
                            awayColor: away.team.color ? '#' + away.team.color : '#ef4444',
                            awayRecord: away.records?.[0]?.summary || '',
                            homeScore: home.score || '0',
                            awayScore: away.score || '0',
                            status: ev.status.type.shortDetail,
                            clock: ev.status.displayClock || '',
                            state: ev.status.type.state,
                            date: ev.date,
                            timestamp: new Date(ev.date).getTime(),
                            events: eventsList,
                            statsText: `📊 الاستحواذ: ${hPoss}-${aPoss} | 🎯 تسديد: ${hShots}-${aShots} | 🚩 ركنيات: ${hCorners}-${aCorners} | 👟 تمرير: ${hPass}-${aPass} | 🚫 تسلل: ${hOffsides}-${aOffsides}`,
                            shootoutHome, shootoutAway,
                            stadiumName: comp.venue?.fullName || '',
                            weatherInfo: ev.weather ? `${ev.weather.displayValue || ''} (${ev.weather.temperature || ''}°)` : '',
                            homeYellow, homeRed, awayYellow, awayRed
                        });

                        // رصد انتهاء المباراة وإعلان الفائز والخاسر والانتقال للمباراة التالية
                        if (!global.finishedMatches) global.finishedMatches = new Set();
                        const matchFinishKey = `FINISHED_${ev.id}`;
                        if (ev.status.type.state === 'post' && !global.finishedMatches.has(matchFinishKey)) {
                            global.finishedMatches.add(matchFinishKey);
                            if (!isFirstFetch) {
                                const hScore = parseInt(home.score) || 0;
                                const aScore = parseInt(away.score) || 0;
                                Promise.all([
                                    formatTeamByOrigin(homeFullName, lg.name),
                                    formatTeamByOrigin(awayFullName, lg.name)
                                ]).then(([homeDisp, awayDisp]) => {
                                    let endAnnouncement = '';
                                    if (hScore > aScore) {
                                        endAnnouncement = `صافرة النهاية! انتهت المباراة، والنتيجة النهائية ${hScore} مقابل ${aScore} لصالح ${homeDisp}، حظ سعيد للفائز ${homeDisp}، وحظ أوفر لفريق ${awayDisp}، سننتقل إلى المباراة التالية الآن.`;
                                    } else if (aScore > hScore) {
                                        endAnnouncement = `صافرة النهاية! انتهت المباراة، والنتيجة النهائية ${aScore} مقابل ${hScore} لصالح ${awayDisp}، حظ سعيد للفائز ${awayDisp}، وحظ أوفر لفريق ${homeDisp}، سننتقل إلى المباراة التالية الآن.`;
                                    } else {
                                        endAnnouncement = `صافرة النهاية! انتهت المباراة بالتعادل ${hScore} مقابل ${aScore} بين ${homeDisp} و ${awayDisp}، حظ سعيد للفريقين، سننتقل إلى المباراة التالية الآن.`;
                                    }
                                    speakLiveCommentator(endAnnouncement, true);
                                    io.emit('switchToNextMatch');
                                });
                            }
                        }
                    });
                }
            } catch (e) {}
        }
    }

isFirstFetch = false;
    allMatchesCache = allMatches;
    latestLiveMatches = allMatches.filter(m => m.state === 'in');

    if (allMatches.length === 0) {
        allMatches.push({
            id: 'default-match',
            league: '🌐 استوديو التحليل العالمي المباشر',
            homeName: 'استوديو',
            homeLogo: '',
            homeColor: '#10b981',
            homeRecord: 'بث حي',
            awayName: 'الجماهير',
            awayLogo: '',
            awayColor: '#fbbf24',
            awayRecord: 'مباشر',
            homeScore: '0',
            awayScore: '0',
            status: 'تغطية تحليلية حية',
            clock: 'LIVE',
            state: 'in',
            date: new Date().toISOString(),
            timestamp: Date.now(),
            events: ['🎙️ أهلاً وسهلاً بكم في استوديو البث المباشر التحليلي العالمي'],
            statsText: '📊 شاركنا توقعاتك وآراءك في التعليقات الآن!',
            shootoutHome: [], shootoutAway: [],
            stadiumName: 'استوديو البث المباشر',
            weatherInfo: '',
            homeYellow: 0, homeRed: 0, awayYellow: 0, awayRed: 0
        });
    }

    allMatches.sort((a, b) => a.timestamp - b.timestamp);
    res.json(allMatches);
});

let fallbackIdx = 0;
let upcomingMatchIdx = 0;
let lastAudienceQuestionTime = Date.now();
const spokenNewsHistory = new Set();
let liveSportsHeadlinesCache = [];
let lastNewsFetchTime = 0;
let feedRotationIdx = 0;

async function fetchFreshSportsHeadlines() {
    if (liveSportsHeadlinesCache.some(h => !spokenNewsHistory.has(h.id) && !spokenNewsHistory.has(h.title))) {
        return liveSportsHeadlinesCache;
    }

    const collected = [];
    const espnHost = ['site', 'api', 'espn', 'com'].join('.');
    const allFeeds = [
        `https://${espnHost}/apis/site/v2/sports/soccer/eng.1/news`,
        `https://${espnHost}/apis/site/v2/sports/soccer/esp.1/news`,
        `https://${espnHost}/apis/site/v2/sports/soccer/uefa.champions/news`,
        `https://${espnHost}/apis/site/v2/sports/soccer/ita.1/news`,
        `https://${espnHost}/apis/site/v2/sports/soccer/ger.1/news`,
        `https://${espnHost}/apis/site/v2/sports/soccer/fra.1/news`,
        `https://${espnHost}/apis/site/v2/sports/soccer/ksa.1/news`,
        `https://${espnHost}/apis/site/v2/sports/soccer/egy.1/news`,
        `https://${espnHost}/apis/site/v2/sports/soccer/fifa.world/news`,
        `https://${espnHost}/apis/site/v2/sports/soccer/uefa.europa/news`,
        `https://${espnHost}/apis/site/v2/sports/soccer/all/news`
    ];

    const rotatedFeeds = [
        ...allFeeds.slice(feedRotationIdx % allFeeds.length),
        ...allFeeds.slice(0, feedRotationIdx % allFeeds.length)
    ];
    feedRotationIdx++;

    for (const url of rotatedFeeds) {
        try {
            const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' } });
            const data = await res.json();
            for (const art of (data.articles || [])) {
                const rawTitle = (art.headline || '').trim();
                const rawDesc = (art.description || '').trim();
                if (!rawTitle || spokenNewsHistory.has(rawTitle)) continue;

                const arTitle = await translateToArabic(rawTitle);
                const arDesc = rawDesc ? await translateToArabic(rawDesc.slice(0, 140)) : '';
                if (arTitle && !spokenNewsHistory.has(arTitle)) {
                    collected.push({
                        id: rawTitle,
                        title: arTitle,
                        detail: arDesc || arTitle,
                        source: 'شبكة التحليل الرياضي المباشر'
                    });

                    if (collected.length >= 2) {
                        liveSportsHeadlinesCache = collected;
                        return liveSportsHeadlinesCache;
                    }
                }
            }
        } catch (e) {}
    }

    if (collected.length > 0) {
        liveSportsHeadlinesCache = collected;
    }
    return liveSportsHeadlinesCache;
}

app.get('/api/studio-news', async (req, res) => {
    const items = await fetchFreshSportsHeadlines();
    res.json(items);
});

const AUDIENCE_QUESTIONS = [
    'سؤال سريع للجمهور المتابع معنا: من تتوقع أن يحسم اللقب هذا الموسم؟ اكتب اسم فريقك في التعليقات!',
    'شاركنا رأيك الآن في الشات: من هو أفضل لاعب في العالم حالياً من وجهة نظرك؟',
    'تحدي التوقعات للجمهور: ما هي النتيجة التي تتوقعها لأقوى مباريات اليوم؟ اكتب توقعك في التعليقات!',
    'اكتب اسم ناديك المفضل في التعليقات لنحيي جماهيره على الهواء مباشرة في استوديو تيربو لايف!'
];

app.get('/api/next-commentary', async (req, res) => {
    try {
        if (commentQueue.length > 0) {
            const nextText = commentQueue.shift();
            return res.json({ text: nextText, audioUrl: '/api/tts?text=' + encodeURIComponent(nextText) });
        }

        if (allMatchesCache.length === 0) {
            await fetch(`http://localhost:${process.env.PORT || 3000}/api/matches`).catch(() => {});
        }

        const liveM = allMatchesCache.find(m => m.state === 'in' && m.id !== 'default-match');
        if (liveM) {
            const liveLine = await generateContinuousMatchCommentary(liveM);
            return res.json({ text: liveLine, audioUrl: '/api/tts?text=' + encodeURIComponent(liveLine) });
        }


        const now = Date.now();
        if ((now - lastAudienceQuestionTime) >= (15 * 60 * 1000)) {
            lastAudienceQuestionTime = now;
            const qText = AUDIENCE_QUESTIONS[fallbackIdx % AUDIENCE_QUESTIONS.length];
            fallbackIdx++;
            return res.json({ text: qText, audioUrl: '/api/tts?text=' + encodeURIComponent(qText) });
        }

        let headlines = await fetchFreshSportsHeadlines();
        let freshNews = headlines.find(h => !spokenNewsHistory.has(h.id) && !spokenNewsHistory.has(h.title));

        if (!freshNews) {
            liveSportsHeadlinesCache = [];
            headlines = await fetchFreshSportsHeadlines();
            freshNews = headlines.find(h => !spokenNewsHistory.has(h.id) && !spokenNewsHistory.has(h.title));
        }

        if (freshNews) {
            spokenNewsHistory.add(freshNews.id);
            spokenNewsHistory.add(freshNews.title);
            const studioText = `من استوديو التحليل الرياضي المباشر: ${freshNews.title}. ${freshNews.detail !== freshNews.title ? freshNews.detail : ''}`;
            return res.json({ text: studioText, audioUrl: '/api/tts?text=' + encodeURIComponent(studioText) });
        }

        const upcomingMatches = allMatchesCache.filter(m => m.state === 'pre' && m.id !== 'default-match' && !spokenNewsHistory.has('PRE_' + m.id));
        if (upcomingMatches.length > 0) {
            const upMatch = upcomingMatches[0];
            spokenNewsHistory.add('PRE_' + upMatch.id);

            const homeAr = await formatTeamByOrigin(upMatch.homeName, upMatch.league);
            const awayAr = await formatTeamByOrigin(upMatch.awayName, upMatch.league);
            const rawTime = new Date(upMatch.timestamp).toLocaleTimeString('ar-EG', {
                timeZone: 'Africa/Cairo',
                hour: 'numeric',
                minute: '2-digit',
                hour12: true
            });
            const matchTime = rawTime.replace(/\s*م\.?$/g, ' مساءً').replace(/\s*ص\.?$/g, ' صباحاً');
            const studioPreview = `في استوديو التحليل قبل انطلاق القمة: مواجهة مرتقبة في ${upMatch.league} تجمع بين ${homeAr} و ${awayAr} في تمام الساعة ${matchTime}، قراءة فنية منتظرة وصراع تكتيكي كبير بين المدربين.`;
            return res.json({ text: studioPreview, audioUrl: '/api/tts?text=' + encodeURIComponent(studioPreview) });
        }

        const finishedMatches = allMatchesCache.filter(m => m.state === 'post' && m.id !== 'default-match' && !spokenNewsHistory.has('POST_' + m.id));
        if (finishedMatches.length > 0) {
            const finM = finishedMatches[0];
            spokenNewsHistory.add('POST_' + finM.id);

            const homeAr = await formatTeamByOrigin(finM.homeName, finM.league);
            const awayAr = await formatTeamByOrigin(finM.awayName, finM.league);
            const postAnalysis = `قراءة تحليلية لنتائج الجولة في ${finM.league}: انتهت مواجهة ${homeAr} و ${awayAr} بنتيجة ${finM.homeScore} مقابل ${finM.awayScore}، أداء لافت وأرقام مميزة رصدتها كاميرات التحليل الفني.`;
            return res.json({ text: postAnalysis, audioUrl: '/api/tts?text=' + encodeURIComponent(postAnalysis) });
        }

        if (spokenNewsHistory.size > 0) {
            spokenNewsHistory.clear();
            liveSportsHeadlinesCache = [];
            const newestCycle = await fetchFreshSportsHeadlines();
            if (newestCycle.length > 0) {
                const item = newestCycle[0];
                spokenNewsHistory.add(item.id);
                spokenNewsHistory.add(item.title);
                const textOut = `تحديثات جديدة في استوديو التحليل الرياضي: ${item.title}. ${item.detail !== item.title ? item.detail : ''}`;
                return res.json({ text: textOut, audioUrl: '/api/tts?text=' + encodeURIComponent(textOut) });
            }
        }

        const defaultLine = 'نواصل معكم التغطية التحليلية الحية من استوديو تيربو لايف لأحدث أخبار الملاعب والصفقات واستعدادات الأندية الكبرى لمباريات اليوم.';
        res.json({ text: defaultLine, audioUrl: '/api/tts?text=' + encodeURIComponent(defaultLine) });
    } catch (e) {
        res.status(500).end();
    }
});

const WELCOME_BROADCAST = 'أهلاً وسهلاً بكم في استوديو البث المباشر التحليلي العالمي، انضم إلينا الآن لمتابعة آخر التحليلات الرياضية وأهم أخبار الملاعب، واكتب لنا في التعليقات اسم فريقك المفضل وتوقعاتك لمباريات اليوم!';
setInterval(() => {
    speakLiveCommentator(WELCOME_BROADCAST, true);
}, 30 * 60 * 1000);

const serverPhotoCache = {};
app.get('/api/player-photo', async (req, res) => {
    try {
        const rawName = (req.query.name || '').trim();
        const fullName = (req.query.full || '').trim();
        const teamName = (req.query.team || '').trim();
        const cleanName = rawName.replace(/^[A-Za-zÀ-ÿ]{1,2}\.\s*/, '').trim();
        const searchTarget = (fullName || cleanName).trim();
        if (!searchTarget || searchTarget.length < 2) return res.json({ url: '' });

        const cacheKey = searchTarget.toLowerCase();
        if (serverPhotoCache[cacheKey]) {
            return res.json({ url: serverPhotoCache[cacheKey], cleanName });
        }

        // 1. المحاولة الأولى: ويكيبيديا (للدقة العالية)
        const wikiHost = ['en', 'wikipedia', 'org'].join('.');
        for (const q of [...new Set([cleanName, fullName].filter(Boolean))]) {
            const searchUrl = `https://${wikiHost}/w/api.php?action=query&generator=search&gsrsearch=${encodeURIComponent(q + ' footballer')}&gsrlimit=1&prop=pageimages&pithumbsize=200&format=json`;
            const response = await fetch(searchUrl, { headers: { 'User-Agent': 'TurboLiveStudio/1.0' } });
            const data = await response.json();
            const firstPage = Object.values(data?.query?.pages || {})[0];
            const photoUrl = firstPage?.thumbnail?.source || '';
            if (photoUrl) {
                serverPhotoCache[cacheKey] = photoUrl;
                return res.json({ url: photoUrl, cleanName });
            }
        }

        // 2. المحاولة الثانية: محرك بحث DuckDuckGo Images بالاسم والنادي
        const searchQuery = `${searchTarget} ${teamName} footballer face`.trim();
        const ddgHost = ['duckduckgo', 'com'].join('.');
        const pageRes = await fetch(`https://${ddgHost}/?q=${encodeURIComponent(searchQuery)}`, {
            headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' }
        });
        const pageHtml = await pageRes.text();
        const vqdMatch = pageHtml.match(/vqd=["']?([^"'&]+)/);

        if (vqdMatch && vqdMatch[1]) {
            const imgRes = await fetch(`https://${ddgHost}/i.js?l=us-en&o=json&q=${encodeURIComponent(searchQuery)}&vqd=${vqdMatch[1]}&f=,,,&p=1`, {
                headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' }
            });
            const imgData = await imgRes.json();
            const validImg = (imgData?.results || []).find(r => r.image && r.image.startsWith('http') && !r.image.includes('fbsbx'));
            if (validImg) {
                const chosenUrl = validImg.thumbnail || validImg.image;
                serverPhotoCache[cacheKey] = chosenUrl;
                return res.json({ url: chosenUrl, cleanName });
            }
        }

        // 3. المحاولة الثالثة: محرك بحث Bing Images كاحتياطي أخير
        const bingHost = ['www', 'bing', 'com'].join('.');
        const bingRes = await fetch(`https://${bingHost}/images/search?q=${encodeURIComponent(searchQuery)}&first=1`, {
            headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' }
        });
        const bingHtml = await bingRes.text();
        const murlMatch = bingHtml.match(/murl&quot;:&quot;(https?:\/\/[^&]+\.(?:jpg|jpeg|png|webp))/i);
        if (murlMatch && murlMatch[1]) {
            serverPhotoCache[cacheKey] = murlMatch[1];
            return res.json({ url: murlMatch[1], cleanName });
        }

        res.json({ url: '' });
    } catch (e) {
        res.json({ url: '' });
    }
});



let activeTikTokConn = null;

io.on('connection', (socket) => {
    socket.on('connectTikTok', async ({ username, sessionId }) => {
        try {
            if (activeTikTokConn) {
                try { activeTikTokConn.disconnect(); } catch (e) {}
                activeTikTokConn = null;
            }
            const cleanUser = (username || '').replace(/^@/, '').trim();
            if (!cleanUser) return socket.emit('tiktokStatus', { connected: false, error: 'يرجى إدخال اسم المستخدم' });

            const options = { processInitialData: false, enableExtendedGiftInfo: true };
            if (sessionId) options.sessionId = sessionId;

            const conn = new TikTokConnector(cleanUser, options);
            activeTikTokConn = conn;

            await conn.connect();
            socket.emit('tiktokStatus', { connected: true });

            conn.on('chat', (data) => {
                io.emit('newChat', {
                    user: data.nickname || data.uniqueId,
                    avatar: data.profilePictureUrl,
                    comment: data.comment
                });
                io.emit('newComment', {
                    user: data.nickname || data.uniqueId,
                    comment: data.comment
                });
            });

            conn.on('like', (data) => {
                io.emit('newLike', {
                    user: data.nickname || data.uniqueId,
                    avatar: data.profilePictureUrl,
                    count: data.likeCount || 1,
                    likeCount: data.likeCount || 1
                });
            });

            conn.on('gift', (data) => {
                if (data.giftType === 1 && !data.repeatEnd) return;
                io.emit('thankGift', {
                    user: data.nickname || data.uniqueId,
                    avatar: data.profilePictureUrl,
                    giftName: data.giftName || 'الهدية',
                    giftImg: data.giftPictureUrl || '',
                    count: data.repeatCount || 1
                });
            });

            conn.on('follow', (data) => {
                io.emit('newFollow', {
                    user: data.nickname || data.uniqueId,
                    avatar: data.profilePictureUrl
                });
            });

            conn.on('share', (data) => {
                io.emit('newShare', {
                    user: data.nickname || data.uniqueId,
                    avatar: data.profilePictureUrl
                });
            });

            conn.on('streamEnd', () => {
                io.emit('tiktokStatus', { connected: false, error: 'انتهى البث المباشر على تيك توك' });
            });
        } catch (err) {
            socket.emit('tiktokStatus', { connected: false, error: err?.message || 'تأكد أن الحساب في وضع البث المباشر الآن' });
        }
    });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
    console.log(`Server running on port ${PORT}`);
    fetch(`http://localhost:${PORT}/api/matches`).catch(() => {});
    setInterval(() => {
        fetch(`http://localhost:${PORT}/api/matches`).catch(() => {});
    }, 15000);
});
