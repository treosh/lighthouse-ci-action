'use strict';

const fs = require('fs');
const jpeg = require('jpeg-js');

/**
 * @typedef {import('../speedline').IncludeType} IncludeType
 * @typedef {import('../speedline').Options<IncludeType>} Options
 * @typedef {import('../speedline').TraceEvent} TraceEvent
 * @typedef {import('../speedline').Output['frames'][number]} Frame
 * @typedef {import('jpeg-js').RawImageData<Buffer>} ImageData
 */

/**
 * @param {number} x
 * @param {number} y
 * @param {number} channel
 * @param {number} width
 * @param {Buffer} buff
 */
function getPixel(x, y, channel, width, buff) {
	return buff[(x + y * width) * 4 + channel];
}

/**
 * @param {number} i
 * @param {number} j
 * @param {ImageData} img
 */
function isWhitePixel(i, j, img) {
	return getPixel(i, j, 0, img.width, img.data) >= 249 &&
			getPixel(i, j, 1, img.width, img.data) >= 249 &&
			getPixel(i, j, 2, img.width, img.data) >= 249;
}

/** @param {ImageData} img */
function convertPixelsToHistogram(img) {
	const createHistogramArray = function () {
		const ret = [];
		for (let i = 0; i < 256; i++) {
			ret[i] = 0;
		}
		return ret;
	};

	const width = img.width;
	const height = img.height;

	const histograms = [
		createHistogramArray(),
		createHistogramArray(),
		createHistogramArray()
	];

	for (let j = 0; j < height; j++) {
		for (let i = 0; i < width; i++) {
			// Erase pixels considered as white
			if (isWhitePixel(i, j, img)) {
				continue;
			}

			for (let channel = 0; channel < histograms.length; channel++) {
				const pixelValue = getPixel(i, j, channel, width, img.data);
				histograms[channel][pixelValue]++;
			}
		}
	}

	return histograms;
}

/**
 * @param {Frame} firstFrame
 * @param {number} ts
 * @return {Frame}
 */
function createWhiteFrame(firstFrame, ts) {
	const {width, height} = firstFrame.getParsedImage();
	/** @type {?Array<Array<number>>} */
	let _histogram = null;
	/** @type {?number} */
	let _progress = null;
	let _isProgressInterpolated = false;
	/** @type {?number} */
	let _perceptualProgress = null;
	let _isPerceptualProgressInterpolated = false;

	const createWhitePixels = () => Buffer.alloc(width * height * 4, 0xFF);

	return {
		getHistogram: function () {
			if (!_histogram) {
				_histogram = [
					new Array(256).fill(0),
					new Array(256).fill(0),
					new Array(256).fill(0)
				];
			}
			return _histogram;
		},

		getTimeStamp: function () {
			return ts;
		},

		setProgress: function (progress, isInterpolated) {
			_progress = progress;
			_isProgressInterpolated = Boolean(isInterpolated);
		},

		setPerceptualProgress: function (progress, isInterpolated) {
			_perceptualProgress = progress;
			_isPerceptualProgressInterpolated = Boolean(isInterpolated);
		},

		getImage: function () {
			return jpeg.encode({
				data: createWhitePixels(),
				width,
				height
			}).data;
		},

		getParsedImage: function () {
			return {
				width,
				height,
				data: createWhitePixels()
			};
		},

		getProgress: function () {
			return /** @type {number} */ (_progress);
		},

		isProgressInterpolated: function () {
			return _isProgressInterpolated;
		},

		getPerceptualProgress: function () {
			return /** @type {number} */ (_perceptualProgress);
		},

		isPerceptualProgressInterpolated: function () {
			return _isPerceptualProgressInterpolated;
		}
	};
}

const screenshotTraceCategory = 'disabled-by-default-devtools.screenshot';

/**
 * @param {string|Array<TraceEvent>|{traceEvents: Array<TraceEvent>}} timeline
 * @param {Options} [opts]
 */
async function extractFramesFromTimeline(timeline, opts) {
	opts = opts || {};
	/** @type {unknown} */
	let trace;
	const rawTimeline = typeof timeline === 'string' ? await fs.promises.readFile(timeline, 'utf-8') : timeline;
	try {
		trace = typeof rawTimeline === 'string' ? JSON.parse(rawTimeline) : rawTimeline;
	} catch (e) {
		const message = e instanceof Error ? e.message : String(e);
		throw new Error('Speedline: Invalid JSON: ' + message, {cause: e});
	}

	/** @type {Array<TraceEvent>|null} */
	let events = null;
	if (Array.isArray(trace)) {
		events = trace;
	} else if (trace && typeof trace === 'object' && 'traceEvents' in trace && Array.isArray(trace.traceEvents)) {
		events = trace.traceEvents;
	}

	if (!events) {
		throw new Error('Speedline: Invalid trace format');
	}

	let startTs = Number.MAX_VALUE;
	let endTs = -Number.MAX_VALUE;
	events.forEach(e => {
		if (!e || typeof e.ts !== 'number' || e.ts === 0) {
			return;
		}

		startTs = Math.min(startTs, e.ts);
		endTs = Math.max(endTs, e.ts);
	});

	startTs = (opts.timeOrigin || startTs) / 1000;
	endTs /= 1000;

	/** @type {?string} */
	let lastFrame = null;
	const rawScreenshots = events.filter(
		e => e && typeof e.cat === 'string' && e.cat.includes(screenshotTraceCategory) && typeof e.ts === 'number' && e.ts >= startTs * 1000
	);
	rawScreenshots.sort((a, b) => a.ts - b.ts);

	/** @type {Array<Frame>} */
	const uniqueFrames = [];
	for (const evt of rawScreenshots) {
		const base64img = evt.args && evt.args.snapshot;
		const timestamp = evt.ts / 1000;

		if (typeof base64img !== 'string' || base64img.length === 0 || base64img === lastFrame) {
			continue;
		}

		lastFrame = base64img;
		const imgBuff = Buffer.from(base64img, 'base64');
		uniqueFrames.push(frame(imgBuff, timestamp));
	}

	if (uniqueFrames.length === 0) {
		throw new Error('No screenshots found in trace');
	}
	// add white frame to beginning of trace
	const fakeWhiteFrame = createWhiteFrame(uniqueFrames[0], startTs);
	uniqueFrames.unshift(fakeWhiteFrame);

	return {
		startTs,
		endTs,
		frames: uniqueFrames
	};
}

/**
 * @param {Buffer} imgBuff
 * @param {number} ts
 * @return {Frame}
 */
function frame(imgBuff, ts) {
	/** @type {?Array<Array<number>>} */
	let _histogram = null;
	/** @type {?number} */
	let _progress = null;
	let _isProgressInterpolated = false;
	/** @type {?number} */
	let _perceptualProgress = null;
	let _isPerceptualProgressInterpolated = false;

	return {
		getHistogram: function () {
			if (_histogram) {
				return _histogram;
			}

			const pixels = this.getParsedImage();
			_histogram = convertPixelsToHistogram(pixels);
			return _histogram;
		},

		getTimeStamp: function () {
			return ts;
		},

		setProgress: function (progress, isInterpolated) {
			_progress = progress;
			_isProgressInterpolated = Boolean(isInterpolated);
		},

		setPerceptualProgress: function (progress, isInterpolated) {
			_perceptualProgress = progress;
			_isPerceptualProgressInterpolated = Boolean(isInterpolated);
		},

		getImage: function () {
			return imgBuff;
		},

		getParsedImage: function () {
			return jpeg.decode(imgBuff);
		},

		getProgress: function () {
			return /** @type {number} */ (_progress);
		},

		isProgressInterpolated: function () {
			return _isProgressInterpolated;
		},

		getPerceptualProgress: function () {
			return /** @type {number} */ (_perceptualProgress);
		},

		isPerceptualProgressInterpolated: function () {
			return _isPerceptualProgressInterpolated;
		}
	};
}

module.exports = {
	extractFramesFromTimeline,
	create: frame
};
