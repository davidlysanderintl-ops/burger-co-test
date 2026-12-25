/* Burger & Co. web-test recorder shell v2 (burger-co-test only).
 * NOT part of the TapTap package. Loaded before index.js so the
 * AudioContext hook is in place before the engine starts.
 *
 * v2 (2026-12-26, his phone report): the small top-right REC button
 * is gone - recording is started/stopped from the in-game phone
 * (phone.gd row, shown only when window.__burgerRecorder exists),
 * and while recording a large stop capsule sits lower-left, clear
 * of the joystick (bottom-left corner) and the interact button
 * (bottom-right). Output is always landscape 1280x720: the game
 * canvas is drawn cover-fit into an intermediate 1280x720 canvas
 * at 30fps and that canvas is captured.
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
 * Recording still costs encode + one 720p draw per frame; 30fps
 * cap + Smooth default graphics only reduce it. */
(function () {
	'use strict';
	if (window.__burgerRecorder) return;

	var OUT_W = 1280;
	var OUT_H = 720;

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
	var timerId = 0;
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
		if (now - lastDraw < 1000 / 30 - 2) return;
		lastDraw = now;
		drawOnce();
	}
	function drawOnce() {
		var game = document.getElementById('canvas');
		if (!game || !midCtx) return;
		var sw = game.width;
		var sh = game.height;
		if (!sw || !sh) return;
		/* Cover-fit: fill 1280x720, centre-crop the overflow, so
		 * the file is landscape whatever the phone viewport is. */
		var scale = Math.max(OUT_W / sw, OUT_H / sh);
		var dw = sw * scale;
		var dh = sh * scale;
		try {
			midCtx.fillStyle = '#000';
			midCtx.fillRect(0, 0, OUT_W, OUT_H);
			midCtx.drawImage(game, (OUT_W - dw) / 2, (OUT_H - dh) / 2,
				dw, dh);
		} catch (e) {}
	}

	/* ---------- large stop capsule (only while recording) ---------- */
	var capsule = null;
	function fmt(sec) {
		sec = Math.max(0, Math.floor(sec));
		var m = Math.floor(sec / 60);
		var s = sec % 60;
		return (m < 10 ? '0' : '') + m + ':' + (s < 10 ? '0' : '') + s;
	}
	function buildCapsule() {
		if (capsule || !document.body) return;
		var style = document.createElement('style');
		style.textContent =
			'@keyframes burger-rec-pulse{0%,100%{opacity:1}50%{opacity:.25}}' +
			'#burger-rec-stop{position:fixed;z-index:9999;display:none;' +
			'left:max(10px,env(safe-area-inset-left));' +
			/* Above the joystick corner, clear of interact (right). */
			'bottom:calc(max(10px,env(safe-area-inset-bottom)) + 150px);' +
			'min-width:168px;min-height:60px;padding:12px 20px;' +
			'background:rgba(20,8,10,.72);color:#fff;' +
			'border:2px solid rgba(255,90,80,.85);border-radius:999px;' +
			'font:700 19px/1.2 -apple-system,system-ui,sans-serif;' +
			'touch-action:none;-webkit-tap-highlight-color:transparent}';
		document.head.appendChild(style);
		capsule = document.createElement('button');
		capsule.id = 'burger-rec-stop';
		capsule.type = 'button';
		document.body.appendChild(capsule);
		var lastTouch = 0;
		capsule.addEventListener('touchstart', function (ev) {
			ev.preventDefault();
			ev.stopPropagation();
			lastTouch = Date.now();
			toggle();
		}, { passive: false });
		capsule.addEventListener('click', function (ev) {
			if (Date.now() - lastTouch < 700) return;
			ev.preventDefault();
			ev.stopPropagation();
			toggle();
		});
	}
	function showCapsule(text) {
		buildCapsule();
		if (!capsule) return;
		capsule.textContent = text;
		capsule.style.display = 'block';
	}
	function hideCapsule() {
		if (capsule) capsule.style.display = 'none';
	}
	function capsuleTick() {
		if (recorder) {
			showCapsule('● ' + fmt((Date.now() - startedAt) / 1000) +
				(recHasAudio ? '' : ' 无声') + ' 停止保存');
		}
	}

	/* ---------- start / stop / save ---------- */
	function start() {
		if (recorder || !supported()) return false;
		pendingFile = null;
		hideCapsule();
		if (!mid) {
			mid = document.createElement('canvas');
			mid.width = OUT_W;
			mid.height = OUT_H;
			midCtx = mid.getContext('2d');
		}
		drawOnce();
		var stream;
		try {
			stream = mid.captureStream(30);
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
				videoBitsPerSecond: 8000000,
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
		capsuleTick();
		timerId = setInterval(capsuleTick, 500);
		lastResult = { mime: mime, hasAudio: recHasAudio,
			startedAt: startedAt, width: OUT_W, height: OUT_H };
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
		clearInterval(timerId);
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
			width: OUT_W, height: OUT_H, blob: blob
		};
		hideCapsule();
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
					function () { hideCapsule(); },
					function (err) {
						if (err && err.name === 'AbortError') {
							pendingFile = { file: file, blob: blob, name: name };
							showCapsule('保存视频');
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
			hideCapsule();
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
			width: OUT_W,
			height: OUT_H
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
