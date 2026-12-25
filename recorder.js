/* Burger & Co. web-test recorder shell (burger-co-test only).
 * NOT part of the TapTap package. Loaded before index.js so the
 * AudioContext hook is in place before the engine starts.
 * Canvas captureStream(30) + MediaRecorder; mp4 preferred.
 * Audio: parallel tap on every connect() to ctx.destination into
 * a MediaStreamDestination - original destination connection is
 * always kept, all hook work is try/catch, game audio untouched.
 * If no audio tap exists at record time the clip is silent and
 * the button says so. Recording still costs encode CPU/GPU;
 * 30fps cap + Smooth default graphics only reduce it. */
(function () {
	'use strict';
	if (window.__burgerRecorder) return;

	/* ---------- audio tap (best effort, never breaks game audio) --- */
	var audioDests = []; // [{ctx, dest}] in creation order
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
	} catch (e) { /* no WebAudio: silent recording */ }

	function audioTrack() {
		// Most recently created running context wins.
		for (var i = audioDests.length - 1; i >= 0; i--) {
			try {
				var tracks = audioDests[i].dest.stream.getAudioTracks();
				if (tracks.length && audioDests[i].ctx.state !== 'closed') {
					return tracks[0];
				}
			} catch (e) { /* keep looking */ }
		}
		return null;
	}

	/* ---------- recorder state ---------- */
	var recorder = null;
	var chunks = [];
	var startedAt = 0;
	var timerId = 0;
	var pendingFile = null;
	var lastResult = null;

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
		var canvas = document.getElementById('canvas');
		return !!(canvas && canvas.captureStream &&
			typeof MediaRecorder !== 'undefined' && pickMime());
	}

	/* ---------- UI ---------- */
	var btn = null;
	var note = null;
	function fmt(sec) {
		sec = Math.max(0, Math.floor(sec));
		var m = Math.floor(sec / 60);
		var s = sec % 60;
		return (m < 10 ? '0' : '') + m + ':' + (s < 10 ? '0' : '') + s;
	}
	function setLabel(main, sub, recording) {
		if (!btn) return;
		btn.innerHTML = '';
		var dot = document.createElement('span');
		dot.textContent = '●';
		dot.style.color = recording ? '#ff3b30' : '#ff6b60';
		dot.style.marginRight = '4px';
		if (recording) dot.style.animation = 'burger-rec-pulse 1s infinite';
		btn.appendChild(dot);
		btn.appendChild(document.createTextNode(main));
		if (note) note.textContent = sub || '';
	}
	function buildUi() {
		if (!document.body || btn) return;
		var style = document.createElement('style');
		style.textContent =
			'@keyframes burger-rec-pulse{0%,100%{opacity:1}50%{opacity:.25}}' +
			'#burger-rec{position:fixed;z-index:9999;' +
			'top:max(6px,env(safe-area-inset-top));' +
			'right:max(6px,env(safe-area-inset-right));' +
			'background:rgba(10,10,14,.55);color:#fff;border:1px solid ' +
			'rgba(255,255,255,.35);border-radius:999px;padding:5px 10px;' +
			'font:600 12px/1.2 -apple-system,system-ui,sans-serif;' +
			'opacity:.75;touch-action:none;-webkit-tap-highlight-color:transparent}' +
			'#burger-rec-note{position:fixed;z-index:9999;' +
			'top:calc(max(6px,env(safe-area-inset-top)) + 30px);' +
			'right:max(8px,env(safe-area-inset-right));color:#ffd60a;' +
			'font:11px/1.2 -apple-system,system-ui,sans-serif;' +
			'text-shadow:0 1px 2px #000;pointer-events:none}';
		document.head.appendChild(style);
		btn = document.createElement('button');
		btn.id = 'burger-rec';
		btn.type = 'button';
		note = document.createElement('div');
		note.id = 'burger-rec-note';
		document.body.appendChild(btn);
		document.body.appendChild(note);
		if (!supported()) {
			setLabel('此浏览器不支持录屏', '', false);
			btn.style.opacity = '.5';
			return;
		}
		setLabel('REC', '', false);
		var lastTouch = 0;
		btn.addEventListener('touchstart', function (ev) {
			ev.preventDefault();
			ev.stopPropagation();
			lastTouch = Date.now();
			toggle();
		}, { passive: false });
		btn.addEventListener('click', function (ev) {
			// Ignore the synthetic click after a touch tap.
			if (Date.now() - lastTouch < 700) return;
			ev.preventDefault();
			ev.stopPropagation();
			toggle();
		});
	}
	if (document.readyState === 'loading') {
		document.addEventListener('DOMContentLoaded', buildUi);
	} else {
		buildUi();
	}

	/* ---------- start / stop / save ---------- */
	function start() {
		if (recorder || !supported()) return false;
		pendingFile = null;
		var canvas = document.getElementById('canvas');
		var stream;
		try {
			stream = canvas.captureStream(30);
		} catch (e) {
			setLabel('REC', '录屏启动失败', false);
			return false;
		}
		var track = audioTrack();
		var hasAudio = false;
		if (track) {
			try {
				stream.addTrack(track);
				hasAudio = true;
			} catch (e) { hasAudio = false; }
		}
		var mime = pickMime();
		try {
			recorder = new MediaRecorder(stream, {
				mimeType: mime,
				videoBitsPerSecond: 8000000,
				audioBitsPerSecond: 128000
			});
		} catch (e) {
			recorder = null;
			setLabel('REC', '录屏启动失败', false);
			return false;
		}
		chunks = [];
		recorder.ondataavailable = function (ev) {
			if (ev.data && ev.data.size) chunks.push(ev.data);
		};
		recorder.onstop = finish;
		recorder.start(1000);
		startedAt = Date.now();
		setLabel('00:00', hasAudio ? '' : '无声', true);
		timerId = setInterval(function () {
			setLabel(fmt((Date.now() - startedAt) / 1000),
				hasAudio ? '' : '无声', true);
		}, 500);
		lastResult = { mime: mime, hasAudio: hasAudio, startedAt: startedAt };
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
			mime: mime, hasAudio: !!(lastResult && lastResult.hasAudio),
			blobSize: blob.size, duration: duration, fileName: name,
			blob: blob
		};
		setLabel('REC', '', false);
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
		setLabel('REC', '已下载', false);
	}

	function save(file, blob, name) {
		if (file && navigator.share && navigator.canShare) {
			var can = false;
			try { can = navigator.canShare({ files: [file] }); } catch (e) {}
			if (can) {
				navigator.share({ files: [file], title: name }).then(
					function () { setLabel('REC', '已保存', false); },
					function (err) {
						if (err && err.name === 'AbortError') {
							pendingFile = { file: file, blob: blob, name: name };
							setLabel('保存视频', '点此保存', false);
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
			return;
		}
		if (recorder) stop();
		else start();
	}

	window.__burgerRecorder = {
		start: start,
		stop: stop,
		toggle: toggle,
		supported: supported,
		isRecording: function () { return !!recorder; },
		audioContexts: function () { return audioDests.length; },
		lastResult: function () { return lastResult; }
	};
})();
