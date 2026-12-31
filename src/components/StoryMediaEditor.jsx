import { useEffect, useMemo, useRef, useState } from 'react';
import { Eraser, PenLine, RotateCcw, RotateCw, Trash2, ZoomIn, Undo2, Redo2 } from 'lucide-react';
import { safeStoryObjectUrl } from '../utils/storyMedia.js';
import { paintLiveSegment, paintStroke } from '../utils/storyDrawing.js';

const ASPECTS = [
  { id: 'story', label: '9:16', ratio: 9 / 16 },
  { id: 'original', label: 'Original', ratio: null },
  { id: 'free', label: 'Free', ratio: 4 / 5 },
];

function isVideo(file) {
  return file?.type?.startsWith('video/') || /\.(mp4|mov|webm|m4v|mkv)$/i.test(file?.name || '');
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function getCropRatio(aspect, width, height) {
  return aspect === 'original' ? width / height || 9 / 16 : ASPECTS.find((item) => item.id === aspect)?.ratio || 9 / 16;
}

const PEN_COLORS = [
  { label: 'White', value: '#ffffff' },
  { label: 'Black', value: '#111111' },
  { label: 'Red', value: '#ef4444' },
  { label: 'Blue', value: '#3b82f6' },
  { label: 'Green', value: '#22c55e' },
  { label: 'Yellow', value: '#facc15' },
  { label: 'Pink', value: '#ec4899' },
  { label: 'Purple', value: '#a855f7' },
];
const MAX_DRAWING_EDGE = 4096;

function drawingCanvasSize(width, height) {
  const scale = Math.min(1, MAX_DRAWING_EDGE / Math.max(width, height, 1));
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

function createDrawingLayer(strokes, width, height) {
  const size = drawingCanvasSize(width, height);
  const canvas = document.createElement('canvas');
  canvas.width = size.width;
  canvas.height = size.height;
  const ctx = canvas.getContext('2d');
  strokes.forEach((stroke) => paintStroke(ctx, stroke, canvas.width, canvas.height));
  return canvas;
}

function drawMediaAndInk(ctx, media, drawingLayer, state, outputWidth, outputHeight, mediaWidth, mediaHeight, cropWidth, cropHeight) {
  const coverScale = Math.max(cropWidth / mediaWidth, cropHeight / mediaHeight);
  const drawWidth = mediaWidth * coverScale * state.zoom;
  const drawHeight = mediaHeight * coverScale * state.zoom;
  ctx.save();
  ctx.translate(outputWidth / 2 + state.x * cropWidth, outputHeight / 2 + state.y * cropHeight);
  ctx.rotate((state.rotation * Math.PI) / 180);
  ctx.drawImage(media, -drawWidth / 2, -drawHeight / 2, drawWidth, drawHeight);
  if (drawingLayer) ctx.drawImage(drawingLayer, -drawWidth / 2, -drawHeight / 2, drawWidth, drawHeight);
  ctx.restore();
}

async function renderImage(file, state, aspect, strokes) {
  const sourceUrl = URL.createObjectURL(file);
  try {
    const image = await new Promise((resolve, reject) => {
      const element = new Image();
      element.onload = () => resolve(element);
      element.onerror = () => reject(new Error('Could not read this image'));
      element.src = safeStoryObjectUrl(sourceUrl);
    });
    const ratio = getCropRatio(aspect, image.naturalWidth, image.naturalHeight);
    const sourceRatio = image.naturalWidth / image.naturalHeight;
    let cropWidth = image.naturalWidth;
    let cropHeight = image.naturalHeight;
    if (sourceRatio > ratio) cropWidth = cropHeight * ratio;
    else cropHeight = cropWidth / ratio;

    const canvas = document.createElement('canvas');
    canvas.width = Math.round(cropWidth);
    canvas.height = Math.round(cropHeight);
    const ctx = canvas.getContext('2d');
    const drawingLayer = createDrawingLayer(strokes, image.naturalWidth, image.naturalHeight);
    drawMediaAndInk(ctx, image, drawingLayer, state, canvas.width, canvas.height, image.naturalWidth, image.naturalHeight, cropWidth, cropHeight);
    const blob = await new Promise((resolve, reject) =>
      canvas.toBlob((result) => (result ? resolve(result) : reject(new Error('Could not render this image'))), 'image/jpeg', 0.92)
    );
    return new File([blob], file.name.replace(/\.[^.]+$/, '') + '-edited.jpg', { type: 'image/jpeg' });
  } finally {
    URL.revokeObjectURL(sourceUrl);
  }
}

async function renderVideo(file, state, aspect, strokes) {
  if (state.rotation === 0 && state.zoom === 1 && state.x === 0 && state.y === 0 && aspect === 'original' && strokes.length === 0) {
    return file;
  }
  const sourceUrl = URL.createObjectURL(file);
  const video = document.createElement('video');
  let stream = null;
  let sourceStream = null;
  let recorder = null;
  try {
    video.src = safeStoryObjectUrl(sourceUrl);
    video.muted = false;
    video.playsInline = true;
    video.preload = 'auto';
    await new Promise((resolve, reject) => {
      video.onloadedmetadata = resolve;
      video.onerror = () => reject(new Error('Could not read this video'));
    });
    const ratio = getCropRatio(aspect, video.videoWidth, video.videoHeight);
    const sourceRatio = video.videoWidth / video.videoHeight;
    const cropWidth = sourceRatio > ratio ? video.videoHeight * ratio : video.videoWidth;
    const cropHeight = sourceRatio > ratio ? video.videoHeight : video.videoWidth / ratio;
    const width = Math.max(2, Math.round(cropWidth));
    const height = Math.max(2, Math.round(cropHeight));
    const canvas = document.createElement('canvas');
    canvas.width = width % 2 ? width - 1 : width;
    canvas.height = height % 2 ? height - 1 : height;
    const ctx = canvas.getContext('2d');
    const drawingLayer = createDrawingLayer(strokes, video.videoWidth, video.videoHeight);
    if (typeof MediaRecorder === 'undefined' || !canvas.captureStream || !video.captureStream) {
      if (strokes.length) throw new Error('Drawing export for video is not supported in this browser');
      return file;
    }
    stream = canvas.captureStream(30);
    sourceStream = video.captureStream();
    sourceStream.getAudioTracks().forEach((track) => stream.addTrack(track));
    const mimeType = MediaRecorder.isTypeSupported('video/webm;codecs=vp9,opus')
      ? 'video/webm;codecs=vp9,opus'
      : 'video/webm';
    recorder = new MediaRecorder(stream, { mimeType });
    const chunks = [];
    recorder.ondataavailable = (event) => event.data.size && chunks.push(event.data);
    const done = new Promise((resolve, reject) => {
      recorder.onerror = () => reject(new Error('Could not render this video'));
      recorder.onstop = () => resolve();
    });
    const draw = () => {
      if (video.ended || video.paused) return;
      ctx.save();
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      drawMediaAndInk(ctx, video, drawingLayer, state, canvas.width, canvas.height, video.videoWidth, video.videoHeight, cropWidth, cropHeight);
      ctx.restore();
      requestAnimationFrame(draw);
    };
    video.onended = () => recorder.stop();
    recorder.start(250);
    await video.play();
    draw();
    await done;
    return new File([new Blob(chunks, { type: mimeType })], file.name.replace(/\.[^.]+$/, '') + '-edited.webm', { type: mimeType });
  } finally {
    if (recorder?.state === 'recording') recorder.stop();
    stream?.getTracks().forEach((track) => track.stop());
    sourceStream?.getTracks().forEach((track) => track.stop());
    video.pause();
    video.removeAttribute('src');
    video.load();
    URL.revokeObjectURL(sourceUrl);
  }
}

export default function StoryMediaEditor({ file, onCancel, onDone, onError }) {
  const video = isVideo(file);
  const previewRef = useRef(null);
  const [sourceUrl, setSourceUrl] = useState(null);
  const [aspect, setAspect] = useState('story');
  const [state, setState] = useState({ rotation: 0, zoom: 1, x: 0, y: 0 });
  const [history, setHistory] = useState([]);
  const [future, setFuture] = useState([]);
  const [busy, setBusy] = useState(false);
  const [mediaRatio, setMediaRatio] = useState(9 / 16);
  const [mediaSize, setMediaSize] = useState({ width: 0, height: 0 });
  const [drawMode, setDrawMode] = useState(null);
  const [penColor, setPenColor] = useState(PEN_COLORS[0].value);
  const [customPenColor, setCustomPenColor] = useState(PEN_COLORS[0].value);
  const [brushSize, setBrushSize] = useState(12);
  const [strokes, setStrokes] = useState([]);
  const [drawingHistory, setDrawingHistory] = useState([]);
  const [drawingRedo, setDrawingRedo] = useState([]);
  const drawingCanvasRef = useRef(null);
  const activeStrokeRef = useRef(null);
  const dragRef = useRef(null);
  const rotateRef = useRef(null);
  const pointersRef = useRef(new Map());
  const pinchRef = useRef(null);

  useEffect(() => {
    const nextUrl = URL.createObjectURL(file);
    setSourceUrl(safeStoryObjectUrl(nextUrl));
    setState({ rotation: 0, zoom: 1, x: 0, y: 0 });
    setAspect('story');
    setHistory([]);
    setFuture([]);
    setMediaSize({ width: 0, height: 0 });
    setStrokes([]);
    setDrawingHistory([]);
    setDrawingRedo([]);
    setDrawMode(null);
    return () => {
      URL.revokeObjectURL(nextUrl);
      setSourceUrl((current) => (current === nextUrl ? null : current));
    };
  }, [file]);

  const aspectRatio = useMemo(() => aspect === 'original'
    ? mediaRatio
    : ASPECTS.find((item) => item.id === aspect)?.ratio || 9 / 16, [aspect, mediaRatio]);
  const drawingSize = useMemo(() => drawingCanvasSize(mediaSize.width, mediaSize.height), [mediaSize]);
  const previewStyle = {
    transform: `translate(${state.x * 100}%, ${state.y * 100}%) rotate(${state.rotation}deg) scale(${state.zoom})`,
  };

  useEffect(() => {
    const canvas = drawingCanvasRef.current;
    const ctx = canvas?.getContext('2d');
    if (!ctx) return;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    strokes.forEach((stroke) => paintStroke(ctx, stroke, canvas.width, canvas.height));
  }, [drawingSize, strokes]);

  function setLoadedMediaSize(width, height) {
    if (!width || !height) return;
    setMediaSize({ width, height });
    setMediaRatio(width / height);
  }

  function pointOnSource(event) {
    const rect = previewRef.current?.getBoundingClientRect();
    if (!rect || !mediaSize.width || !mediaSize.height) return null;
    const coverScale = Math.max(rect.width / mediaSize.width, rect.height / mediaSize.height);
    const displayedX = event.clientX - rect.left;
    const displayedY = event.clientY - rect.top;
    const translatedX = displayedX - rect.width / 2 - state.x * rect.width;
    const translatedY = displayedY - rect.height / 2 - state.y * rect.height;
    const radians = (state.rotation * Math.PI) / 180;
    const unrotatedX = (translatedX * Math.cos(radians) + translatedY * Math.sin(radians)) / state.zoom + rect.width / 2;
    const unrotatedY = (-translatedX * Math.sin(radians) + translatedY * Math.cos(radians)) / state.zoom + rect.height / 2;
    const sourceX = (unrotatedX - (rect.width - mediaSize.width * coverScale) / 2) / coverScale;
    const sourceY = (unrotatedY - (rect.height - mediaSize.height * coverScale) / 2) / coverScale;
    if (sourceX < 0 || sourceY < 0 || sourceX > mediaSize.width || sourceY > mediaSize.height) return null;
    return { x: sourceX / mediaSize.width, y: sourceY / mediaSize.height, coverScale };
  }

  function startDrawing(event) {
    if (!drawMode || !drawingCanvasRef.current) return;
    event.preventDefault();
    event.stopPropagation();
    const point = pointOnSource(event);
    if (!point) return;
    event.currentTarget.setPointerCapture?.(event.pointerId);
    const size = clamp(brushSize / (point.coverScale * state.zoom * mediaSize.width), 0.0001, 0.2);
    const stroke = {
      tool: drawMode,
      color: penColor,
      size,
      points: [{ x: point.x, y: point.y }],
    };
    activeStrokeRef.current = { pointerId: event.pointerId, stroke };
    const ctx = drawingCanvasRef.current.getContext('2d');
    paintStroke(ctx, stroke, drawingCanvasRef.current.width, drawingCanvasRef.current.height);
  }

  function continueDrawing(event) {
    const active = activeStrokeRef.current;
    if (!active || active.pointerId !== event.pointerId) return;
    event.preventDefault();
    const coalesced = event.nativeEvent?.getCoalescedEvents?.() || [event];
    const ctx = drawingCanvasRef.current?.getContext('2d');
    if (!ctx) return;
    for (const nativeEvent of coalesced) {
      const point = pointOnSource(nativeEvent);
      if (!point) continue;
      const previous = active.stroke.points[active.stroke.points.length - 1];
      active.stroke.points.push({ x: point.x, y: point.y });
      paintLiveSegment(
        ctx,
        active.stroke,
        previous,
        point,
        drawingCanvasRef.current.width,
        drawingCanvasRef.current.height
      );
    }
  }

  function finishDrawing(event) {
    const active = activeStrokeRef.current;
    if (!active || active.pointerId !== event.pointerId) return;
    setStrokes((items) => [...items, active.stroke]);
    setDrawingHistory((items) => [...items, { type: 'stroke', stroke: active.stroke }]);
    setDrawingRedo([]);
    activeStrokeRef.current = null;
  }

  function undoDrawing() {
    const action = drawingHistory[drawingHistory.length - 1];
    if (!action) return;
    if (action.type === 'stroke') setStrokes((items) => items.slice(0, -1));
    else setStrokes(action.strokes);
    setDrawingHistory((items) => items.slice(0, -1));
    setDrawingRedo((items) => [...items, action]);
  }

  function redoDrawing() {
    const action = drawingRedo[drawingRedo.length - 1];
    if (!action) return;
    if (action.type === 'stroke') setStrokes((items) => [...items, action.stroke]);
    else setStrokes([]);
    setDrawingRedo((items) => items.slice(0, -1));
    setDrawingHistory((items) => [...items, action]);
  }

  function update(next) {
    setHistory((items) => [...items.slice(-19), state]);
    setFuture([]);
    setState((current) => ({ ...current, ...next }));
  }
  function reset() {
    update({ rotation: 0, zoom: 1, x: 0, y: 0 });
    setAspect('story');
  }
  function undo() {
    const previous = history.at(-1);
    if (!previous) return;
    setFuture((items) => [state, ...items]);
    setState(previous);
    setHistory((items) => items.slice(0, -1));
  }
  function redo() {
    const next = future[0];
    if (!next) return;
    setHistory((items) => [...items, state]);
    setState(next);
    setFuture((items) => items.slice(1));
  }
  function startDrag(event) {
    if (busy || event.target.closest('.story-editor-rotate-handle')) return;
    event.currentTarget.setPointerCapture?.(event.pointerId);
    pointersRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (pointersRef.current.size === 2) {
      const points = [...pointersRef.current.values()];
      pinchRef.current = {
        startDistance: Math.hypot(points[0].x - points[1].x, points[0].y - points[1].y),
        initial: state,
      };
      dragRef.current = null;
      return;
    }
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      initial: state,
      changed: false,
    };
  }
  function moveDrag(event) {
    if (pointersRef.current.has(event.pointerId)) {
      pointersRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
    }
    if (pinchRef.current && pointersRef.current.size === 2) {
      const points = [...pointersRef.current.values()];
      const distance = Math.hypot(points[0].x - points[1].x, points[0].y - points[1].y);
      setState({
        ...pinchRef.current.initial,
        zoom: clamp(pinchRef.current.initial.zoom * (distance / Math.max(1, pinchRef.current.startDistance)), 1, 3),
      });
      return;
    }
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const rect = previewRef.current?.getBoundingClientRect();
    if (!rect) return;
    drag.changed = true;
    setState({
      ...drag.initial,
      x: clamp(drag.initial.x + (event.clientX - drag.startX) / rect.width, -0.5, 0.5),
      y: clamp(drag.initial.y + (event.clientY - drag.startY) / rect.height, -0.5, 0.5),
    });
  }
  function endDrag(event) {
    pointersRef.current.delete(event.pointerId);
    if (pointersRef.current.size < 2) pinchRef.current = null;
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    if (drag.changed) {
      setHistory((items) => [...items.slice(-19), drag.initial]);
      setFuture([]);
    }
    dragRef.current = null;
  }
  function handleWheel(event) {
    event.preventDefault();
    update({ zoom: clamp(state.zoom - event.deltaY * 0.0015, 1, 3) });
  }
  function startRotate(event) {
    event.stopPropagation();
    event.currentTarget.setPointerCapture?.(event.pointerId);
    const rect = previewRef.current?.getBoundingClientRect();
    if (!rect) return;
    rotateRef.current = {
      pointerId: event.pointerId,
      centerX: rect.left + rect.width / 2,
      centerY: rect.top + rect.height / 2,
      initial: state,
      changed: false,
    };
  }
  function moveRotate(event) {
    const rotate = rotateRef.current;
    if (!rotate || rotate.pointerId !== event.pointerId) return;
    const angle = Math.atan2(event.clientY - rotate.centerY, event.clientX - rotate.centerX) * (180 / Math.PI) + 90;
    rotate.changed = true;
    setState({ ...rotate.initial, rotation: Math.round(angle * 10) / 10 });
  }
  function endRotate(event) {
    const rotate = rotateRef.current;
    if (!rotate || rotate.pointerId !== event.pointerId) return;
    if (rotate.changed) {
      setHistory((items) => [...items.slice(-19), rotate.initial]);
      setFuture([]);
    }
    rotateRef.current = null;
  }
  async function finish() {
    setBusy(true);
    try {
      const edited = video
        ? await renderVideo(file, state, aspect, strokes)
        : await renderImage(file, state, aspect, strokes);
      await onDone(edited);
    } catch (error) {
      onError?.(error.message || 'Could not edit this media');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="story-editor-overlay">
      <div className="story-media-editor" role="dialog" aria-modal="true" aria-label="Edit story media">
        <div className="story-editor-top">
          <button type="button" onClick={onCancel} disabled={busy}>Back</button>
          <strong>Edit story</strong>
          <button type="button" className="story-editor-done" onClick={finish} disabled={busy}>{busy ? 'Rendering…' : 'Done'}</button>
        </div>
        <div
          ref={previewRef}
          className="story-editor-preview"
          style={{ aspectRatio }}
          onPointerDown={startDrag}
          onPointerMove={(event) => {
            moveDrag(event);
            moveRotate(event);
          }}
          onPointerUp={(event) => {
            endDrag(event);
            endRotate(event);
          }}
          onPointerCancel={(event) => {
            endDrag(event);
            endRotate(event);
          }}
          onWheel={handleWheel}
        >
          {video
            ? <video src={safeStoryObjectUrl(sourceUrl)} style={previewStyle} onLoadedMetadata={(event) => setLoadedMediaSize(event.currentTarget.videoWidth, event.currentTarget.videoHeight)} autoPlay loop muted playsInline />
            : <img src={safeStoryObjectUrl(sourceUrl)} style={previewStyle} onLoad={(event) => setLoadedMediaSize(event.currentTarget.naturalWidth, event.currentTarget.naturalHeight)} alt="Story edit preview" />}
          {mediaSize.width > 0 && (
            <canvas
              ref={drawingCanvasRef}
              className={`story-editor-drawing-canvas${drawMode ? ' active' : ''}`}
              width={drawingSize.width}
              height={drawingSize.height}
              aria-label="Story drawing layer"
              onPointerDown={startDrawing}
              onPointerMove={continueDrawing}
              onPointerUp={finishDrawing}
              onPointerCancel={finishDrawing}
              style={previewStyle}
            />
          )}
          <span className="story-editor-crop-frame" aria-hidden />
          <button
            type="button"
            className="story-editor-rotate-handle"
            aria-label={`Rotate media, current angle ${Math.round(state.rotation)} degrees`}
            onPointerDown={startRotate}
          >
            ↻ <span>{Math.round(state.rotation)}°</span>
          </button>
        </div>
        <div className="story-editor-tools">
          <div className="story-editor-drawing-tools" aria-label="Drawing tools">
            <div className="story-editor-tool-row story-editor-drawing-mode-row">
              <button
                type="button"
                className={drawMode === 'pen' ? 'active' : ''}
                aria-pressed={drawMode === 'pen'}
                onClick={() => setDrawMode((mode) => mode === 'pen' ? null : 'pen')}
                title="Draw on media"
              >
                <PenLine size={17} />Draw
              </button>
              <button
                type="button"
                className={drawMode === 'eraser' ? 'active' : ''}
                aria-pressed={drawMode === 'eraser'}
                onClick={() => setDrawMode((mode) => mode === 'eraser' ? null : 'eraser')}
                title="Erase drawings only"
              >
                <Eraser size={17} />Eraser
              </button>
              <button
                type="button"
                className={drawMode === null ? 'active' : ''}
                aria-pressed={drawMode === null}
                onClick={() => setDrawMode(null)}
                title="Move or transform media"
              >
                Move
              </button>
              <button type="button" onClick={undoDrawing} disabled={!drawingHistory.length} title="Undo drawing action">
                <Undo2 size={17} />Undo
              </button>
              <button type="button" onClick={redoDrawing} disabled={!drawingRedo.length} title="Redo drawing action">
                <Redo2 size={17} />Redo
              </button>
              <button
                type="button"
                onClick={() => {
                  if (!strokes.length) return;
                  setDrawingHistory((items) => [...items, { type: 'clear', strokes }]);
                  setDrawingRedo([]);
                  setStrokes([]);
                }}
                disabled={!strokes.length}
                title="Clear all drawings"
              >
                <Trash2 size={17} />Clear
              </button>
            </div>
            {drawMode && (
              <>
                <div className="story-editor-pen-colors" role="group" aria-label="Pen color">
                  {PEN_COLORS.map((color) => (
                    <button
                      key={color.value}
                      type="button"
                      className={`story-editor-pen-color${penColor === color.value ? ' active' : ''}`}
                      style={{ backgroundColor: color.value }}
                      title={color.label}
                      aria-label={color.label}
                      aria-pressed={penColor === color.value}
                      onClick={() => setPenColor(color.value)}
                    />
                  ))}
                  <label className={`story-editor-custom-color${!PEN_COLORS.some((color) => color.value === penColor) ? ' active' : ''}`} title="Custom pen color">
                    <input
                      type="color"
                      value={customPenColor}
                      aria-label="Custom pen color"
                      onChange={(event) => {
                        setCustomPenColor(event.target.value);
                        setPenColor(event.target.value);
                      }}
                    />
                  </label>
                </div>
                <label className="story-editor-brush-size">
                  {drawMode === 'eraser' ? 'Eraser size' : 'Brush size'}
                  <input
                    type="range"
                    min="4"
                    max="40"
                    step="1"
                    value={brushSize}
                    onChange={(event) => setBrushSize(Number(event.target.value))}
                  />
                </label>
              </>
            )}
          </div>
          <div className="story-editor-tool-row">
            <button type="button" onClick={() => update({ rotation: (state.rotation - 90 + 360) % 360 })}><RotateCcw size={17} />Rotate</button>
            <button type="button" onClick={() => update({ rotation: (state.rotation + 90) % 360 })}><RotateCw size={17} />Rotate</button>
            <button type="button" onClick={reset}><RotateCcw size={17} />Reset</button>
          </div>
          <div className="story-editor-tool-row">
            <button type="button" onClick={undo} disabled={!history.length}><Undo2 size={17} />Undo</button>
            <button type="button" onClick={redo} disabled={!future.length}><Redo2 size={17} />Redo</button>
            <label className="story-editor-zoom"><ZoomIn size={17} />Zoom <input type="range" min="1" max="3" step="0.05" value={state.zoom} onChange={(event) => update({ zoom: Number(event.target.value) })} /></label>
          </div>
          <div className="story-editor-aspects" role="group" aria-label="Aspect ratio">
            {ASPECTS.map((item) => <button key={item.id} type="button" className={aspect === item.id ? 'active' : ''} onClick={() => setAspect(item.id)}>{item.label}</button>)}
          </div>
          <p className="story-editor-hint">{video ? 'Video audio is preserved when the browser supports local rendering.' : 'Drag the media to reposition it inside the crop area.'}</p>
        </div>
      </div>
    </div>
  );
}
