document.addEventListener("DOMContentLoaded", () => {
    const steps = Array.from(document.querySelectorAll('.step'));
    const readableSteps = steps.filter(s => s.querySelector('.expand-btn'));
    const scaleObject = document.getElementById('scale-object');
    const bgGrid = document.getElementById('bg-grid');
    const bgPlate = document.getElementById('bg-plate');
    const atlasViewport = document.getElementById('atlas-viewport');
    const atlasCanvas = document.getElementById('atlas-canvas');
    const scaleMetric = document.getElementById('scale-metric');
    const scrollIndicator = document.getElementById('scroll-indicator');
    const body = document.body;

    // GRAND ATLAS + 3D AERIAL OVERFLIGHT & ZENITHAL DIVE CAMERA
    let isReadingMode = false;
    let activeExpandedBlock = null;
    let hasAtlas = false;
    let currentStep = null;
    let loupeReticle = null;
    let flightRaf = null;
    let lastFrameTime = 0;
    let flightInitialized = false;
    let terrainCanvas = null;
    let terrainCtx = null;
    let terrainMesh = null;
    let themeAnimUntil = 0;
    let lastInvertState = null;
    let atlasHotspots = [];
    let atlasTooltip = null;
    const prefersReducedMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    const camState = {
        x: 1800,
        y: 1200,
        zoom: 1.0,
        pitch: 0,
        bank: 0,
        zLift: 0,
        screenX: window.innerWidth * 0.5,
        screenY: window.innerHeight * 0.5,
        baseScale: 0.35
    };

    const camTarget = { ...camState };

    function clamp(v, min, max) {
        return Math.max(min, Math.min(max, v));
    }

    function lerp(a, b, t) {
        return a + (b - a) * t;
    }

    function getStepCam(step, vw, vh) {
        const isDesktop = vw >= 1024;
        const isHero = step.classList.contains('hero');
        return {
            x: parseFloat(step.getAttribute('data-cam-x')) || 1800,
            y: parseFloat(step.getAttribute('data-cam-y')) || 1200,
            zoom: parseFloat(step.getAttribute('data-cam-zoom')) || 1.0,
            rot: parseFloat(step.getAttribute('data-cam-rot')) || 0,
            isHero,
            screenX: (isDesktop && !isHero) ? vw * 0.68 : vw * 0.50,
            screenY: vh * 0.50,
            baseScale: Math.min(vw / 3600, vh / 2400) * (isHero ? 0.94 : 0.90)
        };
    }

    function catmullRom(p0, p1, p2, p3, t) {
        const t2 = t * t;
        const t3 = t2 * t;
        return 0.5 * (
            (2 * p1) +
            (-p0 + p2) * t +
            (2 * p0 - 5 * p1 + 4 * p2 - p3) * t2 +
            (-p0 + 3 * p1 - 3 * p2 + p3) * t3
        );
    }

    function computeFlightTarget() {
        if (!hasAtlas || steps.length === 0) return;
        const vw = window.innerWidth;
        const vh = window.innerHeight;
        const anchorY = vh * 0.5;

        const centers = steps.map(s => {
            const r = s.getBoundingClientRect();
            return r.top + r.height * 0.5;
        });

        let idxA = 0;
        let idxB = 0;
        let rawT = 0;

        if (anchorY <= centers[0]) {
            idxA = 0;
            idxB = 0;
            rawT = 0;
        } else if (anchorY >= centers[centers.length - 1]) {
            idxA = steps.length - 1;
            idxB = steps.length - 1;
            rawT = 0;
        } else {
            for (let i = 0; i < centers.length - 1; i++) {
                if (anchorY >= centers[i] && anchorY <= centers[i + 1]) {
                    idxA = i;
                    idxB = i + 1;
                    const span = Math.max(1, centers[i + 1] - centers[i]);
                    rawT = clamp((anchorY - centers[i]) / span, 0, 1);
                    break;
                }
            }
        }

        const a = getStepCam(steps[idxA], vw, vh);
        const b = getStepCam(steps[idxB], vw, vh);

        // Continuous C2-smooth parameter (no hard dwell cliff, no stop-and-pop yo-yo)
        const u = (idxA === idxB) ? 0 : rawT;
        const easePos = u * u * (3 - 2 * u);

        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const dist = Math.hypot(dx, dy);
        const zoomDiff = Math.abs(b.zoom - a.zoom);
        const shouldFly = !prefersReducedMotion && (dist > 60 || zoomDiff > 0.35);

        // sin²(πu): zero slope & zero acceleration at stations -> silky, weightless liftoff & touchdown
        const s = shouldFly ? Math.sin(Math.PI * u) : 0;
        const arc = s * s;

        const distFactor = clamp(dist / 2200, 0.5, 1.15);

        // Chapter opening hero (#portada) starts in dramatic ~46° diagonal 3D aerial perspective (matching Home!)
        // instead of flat top-down zenithal view, then glides smoothly down to 0° zenith as you enter Section I.
        const heroPitch = prefersReducedMotion ? 0 : 46;
        const heroBank = prefersReducedMotion ? 0 : -5.5;
        const heroZLift = prefersReducedMotion ? 0 : 140;
        const heroYOff = prefersReducedMotion ? 0 : vh * 0.055;

        const aZoom = a.isHero ? a.zoom * 1.18 : a.zoom;
        const bZoom = b.isHero ? b.zoom * 1.18 : b.zoom;
        const baseZoom = lerp(aZoom, bZoom, easePos);

        let finalZoom = baseZoom;
        let pitch = 0;
        let bank = lerp(a.rot, b.rot, easePos);
        let zLift = 0;
        let yOff = 0;

        if (a.isHero && b.isHero) {
            pitch = heroPitch;
            bank = heroBank;
            zLift = heroZLift;
            yOff = heroYOff;
        } else if (a.isHero && !b.isHero) {
            // Smooth monotonic descent from 46° diagonal panorama into zenithal Section I
            pitch = lerp(heroPitch, 0, easePos);
            bank = lerp(heroBank, b.rot, easePos);
            zLift = lerp(heroZLift, 0, easePos);
            yOff = lerp(heroYOff, 0, easePos);
        } else if (!a.isHero && b.isHero) {
            pitch = lerp(0, heroPitch, easePos);
            bank = lerp(a.rot, heroBank, easePos);
            zLift = lerp(0, heroZLift, easePos);
            yOff = lerp(0, heroYOff, easePos);
        } else {
            // Normal section-to-section flight: silky Catmull-Rom 3D overflight across mountains
            const cruiseZoom = Math.min(baseZoom, Math.max(1.22, 1.65 - distFactor * 0.28));
            finalZoom = lerp(baseZoom, cruiseZoom, arc * 0.85);
            const maxPitch = 40 + distFactor * 9;
            pitch = shouldFly ? maxPitch * arc : 0;
            const bankDir = clamp(dx / 1400, -1, 1);
            bank = lerp(a.rot, b.rot, easePos) + (shouldFly ? (-bankDir * 8.5 * arc) : 0);
            zLift = shouldFly ? (115 * distFactor * arc) : 0;
            yOff = vh * 0.04 * arc;
        }

        // Continuous Catmull-Rom spline through stations for seamless unbroken glide from place to place
        let targetX = lerp(a.x, b.x, easePos);
        let targetY = lerp(a.y, b.y, easePos);
        if (shouldFly && dist > 100 && !a.isHero && !b.isHero) {
            const prevStep = steps[Math.max(0, idxA - 1)];
            const nextStep = steps[Math.min(steps.length - 1, idxB + 1)];
            const p0 = prevStep.classList.contains('hero') ? a : getStepCam(prevStep, vw, vh);
            const p3 = nextStep.classList.contains('hero') ? b : getStepCam(nextStep, vw, vh);
            targetX = catmullRom(p0.x, a.x, b.x, p3.x, u);
            targetY = catmullRom(p0.y, a.y, b.y, p3.y, u);
        }

        camTarget.x = targetX;
        camTarget.y = targetY;
        camTarget.zoom = finalZoom;
        camTarget.pitch = pitch;
        camTarget.bank = bank;
        camTarget.zLift = zLift;
        camTarget.screenX = lerp(a.screenX, b.screenX, easePos);
        camTarget.screenY = lerp(a.screenY, b.screenY, easePos) + yOff;
        camTarget.baseScale = lerp(a.baseScale, b.baseScale, easePos);
    }

    // TRUE 3D WIREFRAME MOUNTAIN TERRAIN + TERRAIN-DRAPED GEOGLYPHS (Synced to Atlas Camera)
    let terrainPeaks = [];
    let terrainPads = [];

    function sampleTerrainHeight(x, y) {
        let h = 0;
        for (let p = 0; p < terrainPeaks.length; p++) {
            const pk = terrainPeaks[p];
            const dx = x - pk.x;
            const dy = y - pk.y;
            const ca = Math.cos(pk.ang);
            const sa = Math.sin(pk.ang);
            const u = dx * ca + dy * sa;
            const v = -dx * sa + dy * ca;
            const d2 = (u / pk.rx) ** 2 + (v / pk.ry) ** 2;
            if (d2 < 7.0) {
                h += pk.amp * Math.exp(-d2 * 1.15);
            }
        }
        const ridge =
            32 * Math.sin(x * 0.0052 + y * 0.0031) * Math.cos(y * 0.0044 - x * 0.0019) +
            20 * Math.sin(x * 0.011 - y * 0.0085 + 1.1);
        h = Math.max(0, h + ridge);

        // Clean flat alpine valleys around every diagram (precision geometry stays crisp, surrounded by graceful ridges)
        for (let k = 0; k < terrainPads.length; k++) {
            const dist = Math.hypot(x - terrainPads[k].x, y - terrainPads[k].y);
            if (dist < 260) {
                return 0;
            } else if (dist < 460) {
                const t = (dist - 260) / 200;
                h *= t * t * (3 - 2 * t);
            }
        }
        return h;
    }

    function seededRng(seedStr) {
        let h = 2166136261 >>> 0;
        for (let i = 0; i < seedStr.length; i++) {
            h ^= seedStr.charCodeAt(i);
            h = Math.imul(h, 16777619);
        }
        return () => {
            h += 0x6D2B79F5;
            let t = Math.imul(h ^ (h >>> 15), 1 | h);
            t ^= t + Math.imul(t ^ (t >>> 7), 61 | t);
            return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
        };
    }

    function initMountainTerrain(seedStr = 'las-escalas') {
        const cols = 68;
        const rows = 46;
        const minX = -600, maxX = 4200;
        const minY = -600, maxY = 3000;

        // Only carve flat alpine basins for sections that actually have titled diagrams (Prologue stays unbroken virgin terrain!)
        terrainPads = steps
            .filter(s => !s.classList.contains('hero') && s.querySelector('h2'))
            .map(s => ({
                x: parseFloat(s.getAttribute('data-cam-x')) || 1800,
                y: parseFloat(s.getAttribute('data-cam-y')) || 1200
            }));

        // Generate a unique, deterministic mountain geography per chapter placed in the ridges between & around valleys
        const rand = seededRng(seedStr);
        terrainPeaks = [];

        // 10 interior ridges placed in clear gaps away from station centers
        let attempts = 0;
        while (terrainPeaks.length < 10 && attempts < 140) {
            attempts++;
            const px = 180 + rand() * 3240;
            const py = 160 + rand() * 2080;
            let tooClose = false;
            for (let k = 0; k < terrainPads.length; k++) {
                if (Math.hypot(px - terrainPads[k].x, py - terrainPads[k].y) < 380) {
                    tooClose = true;
                    break;
                }
            }
            if (!tooClose) {
                terrainPeaks.push({
                    x: px,
                    y: py,
                    amp: 165 + rand() * 65,
                    rx: 320 + rand() * 190,
                    ry: 190 + rand() * 150,
                    ang: (rand() - 0.5) * 1.4
                });
            }
        }
        // 5 perimeter horizon ranges framing the edges of the Atlas
        const perimeter = [
            { x: -200, y: 500 + rand() * 1200 },
            { x: 3820, y: 500 + rand() * 1200 },
            { x: 1100 + rand() * 1400, y: -240 },
            { x: 1100 + rand() * 1400, y: 2620 },
            { x: 320 + rand() * 400, y: 2420 }
        ];
        perimeter.forEach(p => {
            terrainPeaks.push({
                x: p.x,
                y: p.y,
                amp: 185 + rand() * 45,
                rx: 420 + rand() * 200,
                ry: 240 + rand() * 150,
                ang: (rand() - 0.5) * 0.9
            });
        });

        const verts = [];
        for (let r = 0; r < rows; r++) {
            const y = minY + (r / (rows - 1)) * (maxY - minY);
            for (let c = 0; c < cols; c++) {
                const x = minX + (c / (cols - 1)) * (maxX - minX);
                const h = sampleTerrainHeight(x, y);
                verts.push({ x, y, z: h, sx: 0, sy: 0, sz: 0, vis: false });
            }
        }

        const quads = [];
        for (let r = 0; r < rows - 1; r++) {
            for (let c = 0; c < cols - 1; c++) {
                const i0 = r * cols + c;
                const i1 = i0 + 1;
                const i2 = i0 + cols + 1;
                const i3 = i0 + cols;
                const maxH = Math.max(verts[i0].z, verts[i1].z, verts[i2].z, verts[i3].z);
                quads.push({ type: 0, i0, i1, i2, i3, maxH, depth: 0 });
            }
        }
        terrainMesh = { verts, quads };
    }

    function resizeTerrainCanvas() {
        if (!terrainCanvas || !terrainCtx) return;
        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        const w = window.innerWidth;
        const h = window.innerHeight;
        terrainCanvas.width = Math.round(w * dpr);
        terrainCanvas.height = Math.round(h * dpr);
        terrainCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
    }

    function parseRgb(cssColor, fallback) {
        const m = cssColor && cssColor.match(/\d+/g);
        if (m && m.length >= 3) return `${m[0]}, ${m[1]}, ${m[2]}`;
        return fallback;
    }

    function renderMountainTerrain(finalScale, pitchDeg, bankDeg, zLift) {
        if (!terrainCanvas || !terrainCtx || !terrainMesh) return;
        const w = window.innerWidth;
        const h = window.innerHeight;
        terrainCtx.clearRect(0, 0, w, h);

        const flightAlpha = clamp((pitchDeg - 0.8) / 22, 0, 1);
        const meshVis = 0.20 + 0.80 * flightAlpha;

        // Always keep the precision vector SVG sharp and visible (no jagged canvas re-drawing of diagrams)
        atlasCanvas.style.opacity = '1';

        const P = 680;
        const radPitch = pitchDeg * Math.PI / 180;
        const radBank = bankDeg * Math.PI / 180;
        const cosP = Math.cos(radPitch), sinP = Math.sin(radPitch);
        const cosB = Math.cos(radBank), sinB = Math.sin(radBank);
        const cx = camState.x, cy = camState.y;
        const sx0 = camState.screenX, sy0 = camState.screenY;
        const reliefScale = flightAlpha;

        // Read live transitioning CSS colors so Light <-> Dark fades seamlessly with zero blocky patches!
        const cs = getComputedStyle(body);
        const fillCol = cs.backgroundColor || (body.classList.contains('invert') ? 'rgb(13, 14, 16)' : 'rgb(245, 244, 240)');
        const rgb = parseRgb(cs.color, body.classList.contains('invert') ? '238, 235, 228' : '18, 18, 20');

        const verts = terrainMesh.verts;
        for (let i = 0; i < verts.length; i++) {
            const v = verts[i];
            const x1 = (v.x - cx) * finalScale;
            const y1 = (v.y - cy) * finalScale;
            const z1 = v.z * reliefScale * finalScale;

            const x2 = x1 * cosB - y1 * sinB;
            const y2 = x1 * sinB + y1 * cosB;

            const y3 = y2 * cosP - z1 * sinP;
            const z3 = y2 * sinP + z1 * cosP;
            const z4 = z3 - zLift;

            if (z4 < P - 60) {
                const k = P / (P - z4);
                v.sx = sx0 + x2 * k;
                v.sy = sy0 + y3 * k;
                v.sz = z4;
                v.vis = true;
            } else {
                v.vis = false;
            }
        }

        // Back-to-front painter's algorithm for crisp architectural CAD wireframe relief
        const quads = terrainMesh.quads;
        const drawList = [];
        for (let i = 0; i < quads.length; i++) {
            const q = quads[i];
            const v0 = verts[q.i0], v1 = verts[q.i1], v2 = verts[q.i2], v3 = verts[q.i3];
            if (!v0.vis || !v1.vis || !v2.vis || !v3.vis) continue;
            const minSx = Math.min(v0.sx, v1.sx, v2.sx, v3.sx);
            const maxSx = Math.max(v0.sx, v1.sx, v2.sx, v3.sx);
            const minSy = Math.min(v0.sy, v1.sy, v2.sy, v3.sy);
            const maxSy = Math.max(v0.sy, v1.sy, v2.sy, v3.sy);
            if (maxSx < -60 || minSx > w + 60 || maxSy < -60 || minSy > h + 60) continue;
            q.depth = (v0.sz + v1.sz + v2.sz + v3.sz) * 0.25;
            drawList.push(q);
        }

        drawList.sort((a, b) => a.depth - b.depth);

        terrainCtx.lineJoin = 'round';
        terrainCtx.lineWidth = 0.6;
        terrainCtx.fillStyle = fillCol;

        for (let i = 0; i < drawList.length; i++) {
            const item = drawList[i];
            const v0 = verts[item.i0], v1 = verts[item.i1], v2 = verts[item.i2], v3 = verts[item.i3];
            const hNorm = clamp(item.maxH / 210, 0, 1);
            const distFade = clamp(1 - Math.max(0, -item.depth - 200) / 1700, 0.06, 1);
            const baseAlpha = 0.045 + 0.23 * hNorm;
            const lineAlpha = baseAlpha * distFade * meshVis;

            terrainCtx.beginPath();
            terrainCtx.moveTo(v0.sx, v0.sy);
            terrainCtx.lineTo(v1.sx, v1.sy);
            terrainCtx.lineTo(v2.sx, v2.sy);
            terrainCtx.lineTo(v3.sx, v3.sy);
            terrainCtx.closePath();

            if (flightAlpha > 0.01) {
                terrainCtx.fill();
            }
            terrainCtx.strokeStyle = `rgba(${rgb}, ${lineAlpha.toFixed(3)})`;
            terrainCtx.stroke();
        }
    }

    function renderAtlasCamera() {
        if (!hasAtlas || !atlasViewport || !atlasCanvas) return;
        const finalScale = camState.baseScale * camState.zoom;
        const pitch = Math.abs(camState.pitch) < 0.08 ? 0 : camState.pitch;
        const bank = Math.abs(camState.bank) < 0.05 ? 0 : camState.bank;
        const zLift = Math.abs(camState.zLift) < 0.5 ? 0 : camState.zLift;

        // Stay in 3D whenever tilted (even if user pauses mid-scroll!); drop to crisp 2D Retina ONLY at zenith (pitch === 0)
        const is3D = (pitch > 0 || zLift > 0);

        if (is3D) {
            atlasViewport.style.perspective = '680px';
            atlasViewport.style.perspectiveOrigin = `${camState.screenX.toFixed(1)}px ${camState.screenY.toFixed(1)}px`;
            atlasCanvas.style.transform =
                `translate3d(${camState.screenX.toFixed(1)}px, ${camState.screenY.toFixed(1)}px, ${(-zLift).toFixed(1)}px) ` +
                `rotateX(${pitch.toFixed(2)}deg) ` +
                `rotateZ(${bank.toFixed(2)}deg) ` +
                `scale(${finalScale.toFixed(4)}) ` +
                `translate3d(${(-camState.x).toFixed(1)}px, ${(-camState.y).toFixed(1)}px, 0)`;
        } else {
            atlasViewport.style.perspective = 'none';
            const rotPart = bank !== 0 ? `rotate(${bank.toFixed(2)}deg) ` : '';
            atlasCanvas.style.transform =
                `translate(${camState.screenX.toFixed(1)}px, ${camState.screenY.toFixed(1)}px) ` +
                rotPart +
                `scale(${finalScale.toFixed(4)}) ` +
                `translate(${(-camState.x).toFixed(1)}px, ${(-camState.y).toFixed(1)}px)`;
        }

        if (terrainMesh) {
            renderMountainTerrain(finalScale, pitch, bank, zLift);
        }

        const isFlying = pitch > 3.0;
        if (loupeReticle) {
            loupeReticle.classList.toggle('is-flying', isFlying);
        }

        if (scaleMetric && currentStep) {
            const narrativeMetric = currentStep.getAttribute('data-metric') || 1;
            if (currentStep.classList.contains('hero')) {
                scaleMetric.innerHTML = `MAPA · ${Math.round(pitch)}°<br>ESCALA 1:${narrativeMetric}`;
            } else if (isFlying) {
                scaleMetric.innerHTML = `VUELO ${camState.zoom.toFixed(1)}× · ${Math.round(pitch)}°<br>ESCALA 1:${narrativeMetric}`;
            } else {
                scaleMetric.innerHTML = `CENIT ${camState.zoom.toFixed(1)}×<br>ESCALA 1:${narrativeMetric}`;
            }
        }
    }

    function tickFlight(now) {
        if (!lastFrameTime) lastFrameTime = now;
        const dt = Math.min(0.05, (now - lastFrameTime) / 1000);
        lastFrameTime = now;

        if (!isReadingMode) {
            computeFlightTarget();
        }

        const k = 1 - Math.exp(-dt * 4.2);
        camState.x = lerp(camState.x, camTarget.x, k);
        camState.y = lerp(camState.y, camTarget.y, k);
        camState.zoom = lerp(camState.zoom, camTarget.zoom, k);
        camState.pitch = lerp(camState.pitch, camTarget.pitch, k);
        camState.bank = lerp(camState.bank, camTarget.bank, k);
        camState.zLift = lerp(camState.zLift, camTarget.zLift, k);
        camState.screenX = lerp(camState.screenX, camTarget.screenX, k);
        camState.screenY = lerp(camState.screenY, camTarget.screenY, k);
        camState.baseScale = lerp(camState.baseScale, camTarget.baseScale, k);

        const settled =
            Math.abs(camState.x - camTarget.x) < 0.4 &&
            Math.abs(camState.y - camTarget.y) < 0.4 &&
            Math.abs(camState.zoom - camTarget.zoom) < 0.002 &&
            Math.abs(camState.pitch - camTarget.pitch) < 0.05 &&
            Math.abs(camState.bank - camTarget.bank) < 0.05 &&
            Math.abs(camState.zLift - camTarget.zLift) < 0.5 &&
            Math.abs(camState.screenX - camTarget.screenX) < 0.4 &&
            Math.abs(camState.screenY - camTarget.screenY) < 0.4;

        const themeTransitioning = now < themeAnimUntil;

        if (!settled || themeTransitioning) {
            renderAtlasCamera();
            flightRaf = requestAnimationFrame(tickFlight);
        } else {
            Object.assign(camState, camTarget);
            renderAtlasCamera();
            flightRaf = null;
            lastFrameTime = 0;
        }
    }

    function wakeFlight(snap = false) {
        if (!hasAtlas) return;
        computeFlightTarget();
        if (snap || !flightInitialized) {
            Object.assign(camState, camTarget);
            flightInitialized = true;
            renderAtlasCamera(true);
            return;
        }
        if (!flightRaf) {
            lastFrameTime = 0;
            flightRaf = requestAnimationFrame(tickFlight);
        }
    }

    if (atlasViewport && atlasCanvas) {
        const atlasUrl = atlasViewport.getAttribute('data-atlas');
        if (atlasUrl) {
            hasAtlas = true;
            body.classList.add('has-atlas');

            loupeReticle = document.createElement('div');
            loupeReticle.className = 'loupe-reticle';
            atlasViewport.appendChild(loupeReticle);

            // Enable unique procedural 3D CAD mountain relief on every Atlas chapter!
            terrainCanvas = document.createElement('canvas');
            terrainCanvas.className = 'terrain-canvas';
            atlasViewport.insertBefore(terrainCanvas, atlasCanvas);
            terrainCtx = terrainCanvas.getContext('2d');
            initMountainTerrain(atlasUrl.split('?')[0]);
            resizeTerrainCanvas();

            fetch(atlasUrl)
                .then(r => r.text())
                .then(svgText => {
                    atlasCanvas.innerHTML = svgText;
                    wireAtlasHotspots();
                    wakeFlight(true);
                })
                .catch(err => console.error('Atlas SVG load error:', err));
        }
    }

    // Click bottom-left HUD to fly back to overview map when chapter has interactive hotspots
    if (hasAtlas) {
        const heroSection = document.querySelector('.step.hero#portada');
        if (scrollIndicator && heroSection) {
            scrollIndicator.addEventListener('click', () => {
                if (isReadingMode || body.classList.contains('atlas-hero-view') || atlasHotspots.length === 0) return;
                heroSection.scrollIntoView({ behavior: 'smooth', block: 'center' });
            });
        }
    }

    function wireAtlasHotspots() {
        atlasHotspots = [];
        const svg = atlasCanvas && atlasCanvas.querySelector('svg');
        if (!svg) return;

        if (!atlasTooltip) {
            atlasTooltip = document.createElement('div');
            atlasTooltip.className = 'atlas-tooltip';
            document.body.appendChild(atlasTooltip);
        }

        const contentSteps = steps.filter(s => !s.classList.contains('hero'));
        const svgNS = 'http://www.w3.org/2000/svg';

        contentSteps.forEach((step, idx) => {
            const n = idx + 1;
            const g = svg.querySelector(`#placed-station-${n}`) || svg.querySelector(`#station-${n}`);
            if (!g) return;

            g.classList.add('atlas-hotspot');

            // Inject generous invisible hit area around each station's bounding box so clicking is effortless
            try {
                const bb = g.getBBox();
                if (bb && bb.width > 0 && bb.height > 0) {
                    const hit = document.createElementNS(svgNS, 'rect');
                    hit.setAttribute('x', (bb.x - 40).toFixed(1));
                    hit.setAttribute('y', (bb.y - 40).toFixed(1));
                    hit.setAttribute('width', (bb.width + 80).toFixed(1));
                    hit.setAttribute('height', (bb.height + 80).toFixed(1));
                    hit.setAttribute('fill', 'transparent');
                    hit.setAttribute('stroke', 'none');
                    g.insertBefore(hit, g.firstChild);
                }
            } catch (e) {}

            const h2 = step.querySelector('h2 span') || step.querySelector('h2');
            const label = h2 ? h2.textContent.trim() : '';

            g.addEventListener('mouseenter', () => {
                if (isReadingMode || !label) return;
                atlasTooltip.textContent = label;
                atlasTooltip.classList.add('is-visible');
            });

            g.addEventListener('mousemove', (e) => {
                if (isReadingMode || !label) return;
                const tx = Math.min(window.innerWidth - 280, e.clientX + 16);
                const ty = Math.max(16, e.clientY - 36);
                atlasTooltip.style.transform = `translate3d(${tx}px, ${ty}px, 0)`;
            });

            g.addEventListener('mouseleave', () => {
                atlasTooltip.classList.remove('is-visible');
            });

            g.addEventListener('click', (e) => {
                if (isReadingMode) return;
                e.stopPropagation();
                atlasTooltip.classList.remove('is-visible');
                if (currentStep === step) {
                    const tb = step.querySelector('.text-block');
                    if (tb && step.querySelector('.expand-btn')) {
                        openReadingMode(tb);
                        return;
                    }
                }
                step.scrollIntoView({ behavior: 'smooth', block: 'center' });
            });

            atlasHotspots.push({ el: g, step });
        });

        // Show subtle map exploration hint ONLY on chapters that actually have clickable diagrams
        if (atlasHotspots.length > 0) {
            const heroSection = document.querySelector('.step.hero#portada');
            if (heroSection && heroSection.querySelector(':scope > h1') && !heroSection.querySelector('.hero-atlas-hint')) {
                const hint = document.createElement('div');
                hint.className = 'hero-atlas-hint';
                hint.textContent = 'ELEGÍ UN DIAGRAMA EN EL MAPA O DESPLAZÁ ↓';
                heroSection.appendChild(hint);
            }
        }

        updateActiveHotspot();
    }

    function updateActiveHotspot() {
        for (let i = 0; i < atlasHotspots.length; i++) {
            const h = atlasHotspots[i];
            h.el.classList.toggle('is-current-station', h.step === currentStep);
        }
    }

    function updateAtlasCamera(target) {
        if (!hasAtlas || !target) return;
        const isHero = target.classList.contains('hero');
        if (isHero) {
            body.classList.add('atlas-hero-view');
        } else {
            body.classList.remove('atlas-hero-view');
        }
        wakeFlight(false);
    }

    window.addEventListener('scroll', () => {
        if (hasAtlas && !isReadingMode) wakeFlight(false);
    }, { passive: true });

    window.addEventListener('resize', () => {
        if (terrainCanvas) resizeTerrainCanvas();
        if (hasAtlas) wakeFlight(true);
    }, { passive: true });

    // Create top reading progress bar
    const progressBar = document.createElement('div');
    progressBar.className = 'progress-bar';
    document.body.prepend(progressBar);

    // Create reading backdrop for closing modal by clicking outside
    const backdrop = document.createElement('div');
    backdrop.className = 'reading-backdrop';
    document.body.appendChild(backdrop);

    // Smooth logarithmic mapping so kinetic zoom-in / zoom-out feels deep & dramatic
    // without ever pixelating the background plate or breaking layout!
    function computeKineticTransforms(rawScale) {
        const val = Math.max(0.0001, parseFloat(rawScale) || 1);
        const logS = Math.log10(val); // roughly -4 to +2
        // Scale object moves dramatically (0.28x to 3.4x)
        const objScale = Math.max(0.28, Math.min(3.4, Math.pow(1.65, logS)));
        // Architectural grid zooms noticeably (0.65x to 1.85x)
        const gridScale = Math.max(0.65, Math.min(1.85, 1 + logS * 0.22));
        // Official chapter plate breathes/zooms gracefully (0.86x to 1.24x)
        const plateScale = Math.max(0.86, Math.min(1.24, 1 + logS * 0.085));
        return { objScale, gridScale, plateScale };
    }

    function updateProgressBar() {
        const scrollTop = window.scrollY;
        const docHeight = document.documentElement.scrollHeight - window.innerHeight;
        const pct = docHeight > 0 ? Math.min(100, Math.max(0, (scrollTop / docHeight) * 100)) : 0;
        progressBar.style.width = `${pct}%`;
    }
    window.addEventListener('scroll', updateProgressBar, { passive: true });
    updateProgressBar();

    // Activate step visual state
    function activateStep(target) {
        currentStep = target;
        steps.forEach(s => s.classList.remove('is-active'));
        target.classList.add('is-active');

        const renderScale = target.getAttribute('data-scale') || 1;
        const narrativeMetric = target.getAttribute('data-metric') || 1;
        const shape = target.getAttribute('data-shape') || 'square';
        const invert = target.getAttribute('data-invert') === 'true';

        const { objScale, gridScale, plateScale } = computeKineticTransforms(renderScale);

        if (lastInvertState !== null && lastInvertState !== invert && terrainMesh) {
            themeAnimUntil = performance.now() + 900;
        }
        lastInvertState = invert;

        if (invert) {
            body.classList.add('invert');
        } else {
            body.classList.remove('invert');
        }

        if (bgGrid) {
            bgGrid.style.transform = `scale(${gridScale.toFixed(3)})`;
        }
        if (hasAtlas) {
            updateAtlasCamera(target);
            updateActiveHotspot();
        } else {
            if (bgPlate) {
                bgPlate.style.transform = `scale(${plateScale.toFixed(3)})`;
            }
            if (scaleObject) {
                scaleObject.style.transform = `scale(${objScale.toFixed(3)})`;
                scaleObject.className = `scale-object ${shape}`;
            }
            if (scaleMetric) {
                scaleMetric.innerHTML = `ESCALA<br>1:${narrativeMetric}`;
            }
        }

        // Update bottom-left indicator with real section progress (click to fly back to overview map!)
        if (scrollIndicator) {
            const h2 = target.querySelector('h2 span') || target.querySelector('h2');
            if (target.classList.contains('hero')) {
                scrollIndicator.textContent = 'DESPLAZAR ↓';
                scrollIndicator.title = '';
            } else if (h2 && readableSteps.length > 0) {
                const idx = readableSteps.indexOf(target);
                const padIdx = String(idx + 1).padStart(2, '0');
                const padTot = String(readableSteps.length).padStart(2, '0');
                scrollIndicator.textContent = hasAtlas
                    ? `↑ MAPA · ${padIdx}/${padTot} · ${h2.textContent.trim()}`
                    : `${padIdx} / ${padTot} · ${h2.textContent.trim()}`;
                scrollIndicator.title = hasAtlas ? 'Volver al mapa general del capítulo' : '';
            } else {
                const idx = steps.indexOf(target);
                const total = steps.length - 1;
                scrollIndicator.textContent = (hasAtlas && atlasHotspots.length > 0)
                    ? `↑ MAPA · ${String(idx).padStart(2, '0')}/${String(total).padStart(2, '0')}`
                    : `${String(idx).padStart(2, '0')} / ${String(total).padStart(2, '0')}`;
                scrollIndicator.title = (hasAtlas && atlasHotspots.length > 0) ? 'Volver al mapa general del capítulo' : '';
            }
        }
    }

    const observerOptions = {
        root: null,
        rootMargin: '-45% 0px -45% 0px',
        threshold: 0
    };

    const observer = new IntersectionObserver((entries) => {
        if (isReadingMode) return;
        entries.forEach(entry => {
            if (entry.isIntersecting) {
                activateStep(entry.target);
            }
        });
    }, observerOptions);

    steps.forEach(step => observer.observe(step));
    if (steps.length > 0) {
        activateStep(steps[0]);
    }

    // READING MODE LOGIC
    function openReadingMode(textBlock) {
        if (!textBlock) return;
        if (activeExpandedBlock && activeExpandedBlock !== textBlock) {
            activeExpandedBlock.classList.remove('expanded');
            const oldStep = activeExpandedBlock.closest('.step');
            if (oldStep) oldStep.classList.remove('is-reading-step');
        }
        const parentStep = textBlock.closest('.step');
        if (parentStep) {
            parentStep.classList.add('is-active');
            parentStep.classList.add('is-reading-step');
        }
        textBlock.classList.add('expanded');
        body.classList.add('is-reading-mode');
        isReadingMode = true;
        activeExpandedBlock = textBlock;
        textBlock.scrollTop = 0;
    }

    function closeReadingMode() {
        if (activeExpandedBlock) {
            activeExpandedBlock.classList.remove('expanded');
            const oldStep = activeExpandedBlock.closest('.step');
            if (oldStep) oldStep.classList.remove('is-reading-step');
            activeExpandedBlock = null;
        }
        body.classList.remove('is-reading-mode');
        isReadingMode = false;
    }

    // Inject in-modal Prev / Next section buttons for seamless continuous reading
    readableSteps.forEach((step, idx) => {
        const textBlock = step.querySelector('.text-block');
        if (!textBlock || textBlock.querySelector('.modal-sec-nav')) return;

        const navRow = document.createElement('div');
        navRow.className = 'modal-sec-nav';

        const prevBtn = document.createElement('button');
        prevBtn.type = 'button';
        prevBtn.className = 'modal-nav-btn';
        prevBtn.textContent = '← SECCIÓN ANTERIOR';
        prevBtn.disabled = (idx === 0);
        prevBtn.addEventListener('click', () => {
            if (idx > 0) {
                const prevStep = readableSteps[idx - 1];
                closeReadingMode();
                activateStep(prevStep);
                prevStep.scrollIntoView({ behavior: 'instant', block: 'center' });
                openReadingMode(prevStep.querySelector('.text-block'));
            }
        });

        const nextBtn = document.createElement('button');
        nextBtn.type = 'button';
        nextBtn.className = 'modal-nav-btn';
        nextBtn.textContent = 'SIGUIENTE SECCIÓN →';
        nextBtn.disabled = (idx === readableSteps.length - 1);
        nextBtn.addEventListener('click', () => {
            if (idx < readableSteps.length - 1) {
                const nextStep = readableSteps[idx + 1];
                closeReadingMode();
                activateStep(nextStep);
                nextStep.scrollIntoView({ behavior: 'instant', block: 'center' });
                openReadingMode(nextStep.querySelector('.text-block'));
            }
        });

        navRow.appendChild(prevBtn);
        navRow.appendChild(nextBtn);
        textBlock.appendChild(navRow);
    });

    document.querySelectorAll('.expand-btn').forEach(btn => {
        btn.addEventListener('click', (e) => {
            const textBlock = e.target.closest('.text-block');
            openReadingMode(textBlock);
        });
    });

    document.querySelectorAll('.collapse-btn').forEach(btn => {
        btn.addEventListener('click', () => closeReadingMode());
    });

    backdrop.addEventListener('click', () => closeReadingMode());
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && isReadingMode) {
            closeReadingMode();
        }
    });

    // DROPDOWN LOGIC + HIGHLIGHT CURRENT CHAPTER
    const dropdown = document.querySelector('.ui-top-right.dropdown');
    if (dropdown) {
        const trigger = dropdown.querySelector('.dropdown-trigger');
        trigger.addEventListener('click', (e) => {
            e.stopPropagation();
            dropdown.classList.toggle('is-open');
        });
        document.addEventListener('click', (e) => {
            if (!dropdown.contains(e.target)) {
                dropdown.classList.remove('is-open');
            }
        });

        const currentFile = window.location.pathname.split('/').pop() || 'index.html';
        dropdown.querySelectorAll('.dropdown-content a').forEach(a => {
            if (a.getAttribute('href') === currentFile) {
                a.classList.add('is-current');
            }
        });
    }

    // INDIVIDUAL SECTION LINKING & DEEP NAVIGATION
    steps.forEach((step) => {
        const h2 = step.querySelector('h2');
        const secId = step.getAttribute('id') || step.getAttribute('data-sec');
        if (h2 && secId && !h2.querySelector('.section-link-btn')) {
            const titleSpan = document.createElement('span');
            titleSpan.textContent = h2.textContent;
            h2.textContent = '';
            h2.appendChild(titleSpan);

            const linkBtn = document.createElement('button');
            linkBtn.type = 'button';
            linkBtn.className = 'section-link-btn';
            linkBtn.title = 'Copiar enlace directo a esta sección';
            linkBtn.textContent = '[#]';
            linkBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                const url = new URL(window.location.href);
                url.hash = secId;
                window.history.replaceState(null, '', url.toString());
                if (navigator.clipboard) {
                    navigator.clipboard.writeText(url.toString());
                }
                linkBtn.textContent = '[COPIADO]';
                setTimeout(() => { linkBtn.textContent = '[#]'; }, 1600);
            });
            h2.appendChild(linkBtn);
        }
    });

    function navigateToHashSection() {
        const rawHash = decodeURIComponent(window.location.hash || '').replace(/^#/, '');
        if (!rawHash) return;
        const target = document.getElementById(rawHash) || document.querySelector(`.step[data-sec="${rawHash}"]`);
        if (target) {
            setTimeout(() => {
                activateStep(target);
                target.scrollIntoView({ behavior: 'smooth', block: 'center' });
                const params = new URLSearchParams(window.location.search);
                if (params.get('expand') === '1') {
                    const expandBtn = target.querySelector('.expand-btn');
                    if (expandBtn) expandBtn.click();
                }
            }, 250);
        }
    }

    navigateToHashSection();
    window.addEventListener('hashchange', navigateToHashSection);
});
