/* Burger & Co. web-test recorder shell v2 (burger-co-test only).
 * NOT part of the TapTap package. Loaded before index.js so the
 * AudioContext hook is in place before the engine starts.
 *
 * v3 UI (2026-12-26 05:10, his order): recording lives in the
 * in-game phone as the LAST app （录屏）; NO floating button, capsule,
 * dot or timer ever appears over the game, so footage shows zero
 * recorder UI. Start auto-closes the phone; stop = reopen phone >
 * 录屏 app > stop and save. Audio/save logic unchanged from v2.
 * Output keeps the game canvas's OWN aspect at 720p height
 * (v3.1, his 05:19 footage: cover-fit into 1280x720 cropped the
 * left/right of his ~19.5:9 iPhone frame). Width =
 * round-even(720 * srcW/srcH), capped 1600 (height then scales
 * down to preserve aspect); 19.5:9 -> ~1560x720, 16:9 -> 1280x720.
 * Whole frame drawn, no crop, no black bars.
 *
 * Audio root cause of v1 "music missing": OST/voice play through
 * HTMLAudioElements (window.__ba / window.__voice), which bypass
 * WebAudio entirely; v1 only tapped AudioContext destinations
 * (SFX), so music never reached the recording. v2 also hooks
 * media elements with createMediaElementSource into a mixer
 * (parallel to audible output, gain synced to element volume so
 * ducking still works), and mixes every tapped context stream
 * into the same recording track. All hook work is try/catch;
 * failure degrades to silent video, never broken game audio.
 * Recording at 60fps (his order 05:21): captureStream(60), draw
 * every rAF, 12Mbps. Encode + 720p draw cost doubles vs 30fps;
 * Smooth default graphics offsets it, his iPhone is the judge. */
(function () {
	'use strict';
	if (window.__burgerRecorder) return;

	var OUT_H = 720;
	var OUT_W_MAX = 1600;
	var outW = 1280; /* recomputed from source aspect at start() */
	var outH = OUT_H;
	function roundEven(v) { return Math.max(2, Math.round(v / 2) * 2); }
	function computeOutSize(sw, sh) {
		var w = roundEven(OUT_H * sw / sh);
		var h = OUT_H;
		if (w > OUT_W_MAX) {
			w = OUT_W_MAX;
			h = roundEven(OUT_W_MAX * sh / sw);
		}
		return { w: w, h: h };
	}

	/* ---------- audio taps ---------- */
	var audioDests = []; // [{ctx, dest}] WebAudio destination taps
	function destFor(ctx) {
		for (var i = 0; i < audioDests.length; i++) {
			if (audioDests[i].ctx === ctx) return audioDests[i].dest;
		}
		try {
			var dest = ctx.createMediaStreamDestination();
			audioDests.push({ ctx: ctx, dest: dest });
			return dest;
		} catch (e) { return null; }
	}
	try {
		var origConnect = AudioNode.prototype.connect;
		AudioNode.prototype.connect = function (target) {
			var result = origConnect.apply(this, arguments);
			try {
				if (target && this.context &&
						target === this.context.destination) {
					var dest = destFor(this.context);
					if (dest) origConnect.call(this, dest);
				}
			} catch (e) { /* tap failed: game audio already connected */ }
			return result;
		};
	} catch (e) { /* no WebAudio: media elements may still hook */ }

	/* Mixer: one context owning the recording track. Media element
	 * sources live here; tapped context streams enter via
	 * MediaStreamSource. Created lazily at first record start. */
	var mixer = null;      // AudioContext
	var mixerDest = null;  // MediaStreamDestination (recording)
	var mixedStreams = []; // streams already fed into mixerDest
	var hookedEls = [];    // [{el, gain}] media elements routed via mixer
	var failedEls = [];    // elements whose source creation threw
	var volTimer = 0;

	function ensureMixer() {
		if (mixer) return true;
		try {
			var AC = window.AudioContext || window.webkitAudioContext;
			if (!AC) return false;
			mixer = new AC();
			mixerDest = mixer.createMediaStreamDestination();
			return true;
		} catch (e) { mixer = null; mixerDest = null; return false; }
	}
	function resumeAll() {
		try { if (mixer && mixer.state === 'suspended') mixer.resume(); }
		catch (e) {}
		for (var i = 0; i < audioDests.length; i++) {
			try {
				if (audioDests[i].ctx.state === 'suspended') {
					audioDests[i].ctx.resume();
				}
			} catch (e) {}
		}
	}
	/* A real DOM gesture resumes contexts iOS suspended; the phone
	 * row tap reaches us through Godot, not as a DOM gesture. */
	try {
		document.addEventListener('touchstart', resumeAll, true);
		document.addEventListener('click', resumeAll, true);
	} catch (e) {}

	function syncVolumes() {
		for (var i = 0; i < hookedEls.length; i++) {
			try {
				var h = hookedEls[i];
				h.gain.gain.value = h.el.muted ? 0 : h.el.volume;
			} catch (e) {}
		}
	}
	function hookElement(el) {
		if (!el || el.tagName !== 'AUDIO' && el.tagName !== 'VIDEO') {
			return false;
		}
		for (var i = 0; i < hookedEls.length; i++) {
			if (hookedEls[i].el === el) return true;
		}
		for (var j = 0; j < failedEls.length; j++) {
			if (failedEls[j] === el) return false;
		}
		if (!ensureMixer()) return false;
		try {
			/* Same-origin files only (audio/*.m4a on this origin);
			 * createMediaElementSource throws if the element was
			 * already sourced elsewhere - then it stays direct. */
			var src = mixer.createMediaElementSource(el);
			var gain = mixer.createGain();
			gain.gain.value = el.muted ? 0 : el.volume;
			src.connect(gain);
			gain.connect(mixer.destination); // audible path kept
			gain.connect(mixerDest);         // recording tap
			hookedEls.push({ el: el, gain: gain });
			if (!volTimer) volTimer = setInterval(syncVolumes, 250);
			return true;
		} catch (e) {
			failedEls.push(el);
			return false;
		}
	}
	function hookKnownElements() {
		var n = 0;
		try {
			if (window.__ba && hookElement(window.__ba)) n++;
			if (window.__voice && hookElement(window.__voice)) n++;
			var els = document.querySelectorAll('audio,video');
			for (var i = 0; i < els.length; i++) {
				if (hookElement(els[i])) n++;
			}
		} catch (e) {}
		return n;
	}
	function mixContextStreams() {
		var n = 0;
		if (!ensureMixer()) return 0;
		for (var i = 0; i < audioDests.length; i++) {
			try {
				var stream = audioDests[i].dest.stream;
				if (mixedStreams.indexOf(stream) < 0) {
					var src = mixer.createMediaStreamSource(stream);
					src.connect(mixerDest);
					mixedStreams.push(stream);
				}
				n++;
			} catch (e) {}
		}
		return n;
	}
	function audioReady() {
		return audioDests.length > 0 || hookedEls.length > 0 ||
			!!window.__ba || !!window.__voice;
	}

	/* ---------- recorder state ---------- */
	var recorder = null;
	var chunks = [];
	var startedAt = 0;
	var unusedTimerId = 0;
	var pollId = 0;
	var pendingFile = null;
	var lastResult = null;
	var recHasAudio = false;

	var MIMES = [
		'video/mp4;codecs=avc1.640028,mp4a.40.2',
		'video/mp4;codecs=avc1',
		'video/mp4',
		'video/webm;codecs=vp9,opus',
		'video/webm;codecs=vp8,opus',
		'video/webm'
	];
	function pickMime() {
		if (typeof MediaRecorder === 'undefined') return '';
		for (var i = 0; i < MIMES.length; i++) {
			try {
				if (MediaRecorder.isTypeSupported(MIMES[i])) return MIMES[i];
			} catch (e) { /* next */ }
		}
		return '';
	}
	function supported() {
		try {
			var c = document.createElement('canvas');
			return !!(c.captureStream &&
				typeof MediaRecorder !== 'undefined' && pickMime());
		} catch (e) { return false; }
	}

	/* ---------- landscape intermediate canvas ---------- */
	var mid = null;
	var midCtx = null;
	var rafId = 0;
	var lastDraw = 0;
	function drawFrame(now) {
		rafId = requestAnimationFrame(drawFrame);
		drawOnce();
	}
	function drawOnce() {
		var game = document.getElementById('canvas');
		if (!game || !midCtx) return;
		if (!game.width || !game.height) return;
		/* Whole frame, source aspect preserved: no crop, no bars.
		 * outW/outH were sized from this aspect in start(), so the
		 * stretch is at most the even-rounding (<1px). */
		try {
			midCtx.drawImage(game, 0, 0, outW, outH);
		} catch (e) {}
	}

	/* ---------- start / stop / save ---------- */
	function start() {
		if (recorder || !supported()) return false;
		pendingFile = null;
		var game = document.getElementById('canvas');
		var size = computeOutSize(
			game && game.width ? game.width : 1280,
			game && game.height ? game.height : 720);
		outW = size.w;
		outH = size.h;
		if (!mid) {
			mid = document.createElement('canvas');
			midCtx = mid.getContext('2d');
		}
		mid.width = outW;
		mid.height = outH;
		drawOnce();
		var stream;
		try {
			stream = mid.captureStream(60);
		} catch (e) { return false; }
		/* Music/voice elements + WebAudio taps into one track. */
		var sources = 0;
		try {
			sources += hookKnownElements();
			sources += mixContextStreams();
			resumeAll();
			if (mixerDest && sources > 0) {
				var tracks = mixerDest.stream.getAudioTracks();
				if (tracks.length) {
					stream.addTrack(tracks[0]);
					recHasAudio = true;
				} else {
					recHasAudio = false;
				}
			} else {
				recHasAudio = false;
			}
		} catch (e) { recHasAudio = false; }
		var mime = pickMime();
		try {
			recorder = new MediaRecorder(stream, {
				mimeType: mime,
				videoBitsPerSecond: 12000000,
				audioBitsPerSecond: 128000
			});
		} catch (e) {
			recorder = null;
			return false;
		}
		chunks = [];
		recorder.ondataavailable = function (ev) {
			if (ev.data && ev.data.size) chunks.push(ev.data);
		};
		recorder.onstop = finish;
		recorder.start(1000);
		startedAt = Date.now();
		lastDraw = 0;
		rafId = requestAnimationFrame(drawFrame);
		/* Elements created mid-recording (first song tap) hook in. */
		pollId = setInterval(function () {
			hookKnownElements();
			mixContextStreams();
		}, 500);
		lastResult = { mime: mime, hasAudio: recHasAudio,
			startedAt: startedAt, width: outW, height: outH };
		return true;
	}

	function stop() {
		if (!recorder) return Promise.resolve(lastResult);
		return new Promise(function (resolve) {
			var prev = recorder.onstop;
			recorder.onstop = function () {
				prev();
				resolve(lastResult);
			};
			try { recorder.stop(); } catch (e) { resolve(lastResult); }
		});
	}

	function finish() {
		clearInterval(pollId);
		cancelAnimationFrame(rafId);
		var mime = recorder ? recorder.mimeType : pickMime();
		var duration = (Date.now() - startedAt) / 1000;
		recorder = null;
		var blob = new Blob(chunks, { type: mime.split(';')[0] });
		chunks = [];
		var ext = mime.indexOf('mp4') >= 0 ? 'mp4' : 'webm';
		var d = new Date();
		var pad = function (n) { return (n < 10 ? '0' : '') + n; };
		var name = 'burger-co-' + d.getFullYear() + pad(d.getMonth() + 1) +
			pad(d.getDate()) + '-' + pad(d.getHours()) + pad(d.getMinutes()) +
			pad(d.getSeconds()) + '.' + ext;
		var file = null;
		try {
			file = new File([blob], name, { type: blob.type });
		} catch (e) { file = null; }
		lastResult = {
			mime: mime, hasAudio: recHasAudio,
			blobSize: blob.size, duration: duration, fileName: name,
			width: outW, height: outH, blob: blob
		};
		save(file, blob, name);
	}

	function download(blob, name) {
		var url = URL.createObjectURL(blob);
		var a = document.createElement('a');
		a.href = url;
		a.download = name;
		document.body.appendChild(a);
		a.click();
		a.remove();
		setTimeout(function () { URL.revokeObjectURL(url); }, 30000);
	}

	function save(file, blob, name) {
		if (file && navigator.share && navigator.canShare) {
			var can = false;
			try { can = navigator.canShare({ files: [file] }); } catch (e) {}
			if (can) {
				navigator.share({ files: [file], title: name }).then(
					function () { /* saved; app page shows file name */ },
					function (err) {
						if (err && err.name === 'AbortError') {
							pendingFile = { file: file, blob: blob, name: name };
							/* retry from the 录屏 app page (pendingSave) */
						} else {
							download(blob, name);
						}
					});
				return;
			}
		}
		download(blob, name);
	}

	function toggle() {
		if (pendingFile) {
			var p = pendingFile;
			pendingFile = null;
				save(p.file, p.blob, p.name);
			return true;
		}
		if (recorder) { stop(); return true; }
		return start();
	}

	function status() {
		return {
			version: 2,
			supported: supported(),
			recording: !!recorder,
			elapsedSec: recorder ?
				Math.floor((Date.now() - startedAt) / 1000) : 0,
			hasAudio: recorder ? recHasAudio : audioReady(),
			pendingSave: !!pendingFile,
			savedFileName: (!recorder && !pendingFile && lastResult &&
				lastResult.fileName) ? lastResult.fileName : '',
			width: outW,
			height: outH
		};
	}

	window.__burgerRecorder = {
		start: start,
		stop: stop,
		toggle: toggle,
		status: status,
		supported: supported,
		isRecording: function () { return !!recorder; },
		audioContexts: function () { return audioDests.length; },
		hookedElements: function () { return hookedEls.length; },
		lastResult: function () { return lastResult; }
	};
})();
