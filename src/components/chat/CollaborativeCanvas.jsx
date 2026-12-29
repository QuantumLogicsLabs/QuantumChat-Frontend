import { useCallback, useEffect, useRef, useState } from 'react';
import { Eraser, PenLine, Redo2, Trash2, Undo2, X } from 'lucide-react';
import { getSocket } from '../../api/socket.js';
import { paintLiveSegment, paintStroke } from '../../utils/storyDrawing.js';

const COLORS = [
  { label: 'White', value: '#ffffff' },
  { label: 'Black', value: '#111111' },
  { label: 'Red', value: '#ef4444' },
  { label: 'Blue', value: '#3b82f6' },
  { label: 'Green', value: '#22c55e' },
  { label: 'Yellow', value: '#facc15' },
  { label: 'Pink', value: '#ec4899' },
  { label: 'Purple', value: '#a855f7' },
];

function strokeById(strokes, id) {
  return strokes.find((stroke) => stroke.id === id);
}

export default function CollaborativeCanvas({ conversation, currentUser, title, onClose }) {
  const canvasRef = useRef(null);
  const strokesRef = useRef([]);
  const undoStackRef = useRef([]);
  const redoStackRef = useRef([]);
  const activePointerRef = useRef(null);
  const pendingPointsRef = useRef([]);
  const flushTimerRef = useRef(null);
  const [tool, setTool] = useState('pen');
  const [color, setColor] = useState(COLORS[0].value);
  const [customColor, setCustomColor] = useState(COLORS[0].value);
  const [brushSize, setBrushSize] = useState(0.008);
  const [participants, setParticipants] = useState([]);
  const [ready, setReady] = useState(false);
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);

  const redraw = useCallback(() => {
    const canvas = canvasRef.current;
    const rect = canvas?.getBoundingClientRect();
    const context = canvas?.getContext('2d');
    if (!canvas || !context || !rect?.width || !rect?.height) return;
    const scale = window.devicePixelRatio || 1;
    const width = Math.max(1, Math.round(rect.width * scale));
    const height = Math.max(1, Math.round(rect.height * scale));
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    context.setTransform(scale, 0, 0, scale, 0, 0);
    context.clearRect(0, 0, rect.width, rect.height);
    strokesRef.current.forEach((stroke) => {
      if (stroke.active !== false) paintStroke(context, stroke, rect.width, rect.height);
    });
  }, []);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return undefined;
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', redraw);
      redraw();
      return () => window.removeEventListener('resize', redraw);
    }
    const observer = new ResizeObserver(redraw);
    observer.observe(canvas);
    redraw();
    return () => observer.disconnect();
  }, [redraw]);

  useEffect(() => {
    const socket = getSocket();
    if (!socket) {
      setError('Real-time drawing is unavailable. Try again when the signaling connection is restored.');
      return undefined;
    }

    let active = true;
    const conversationType = conversation?.type;
    const conversationId = String(conversation?.id || '');
    const emitJoin = () => {
      if (!socket.connected) return;
      setReady(false);
      setError('');
      socket.emit('canvas:chat:join', { conversationType, conversationId }, (result) => {
        if (!active) {
          if (result?.ok) socket.emit('canvas:chat:leave');
          return;
        }
        if (!result?.ok) {
          setError(result?.error || 'Could not join this drawing session.');
          return;
        }
        strokesRef.current = result.strokes || [];
        undoStackRef.current = result.undoStack || [];
        redoStackRef.current = result.redoStack || [];
        setParticipants(result.participants || []);
        setError('');
        setReady(true);
        setRevision((value) => value + 1);
        requestAnimationFrame(redraw);
      });
    };
    const handleParticipants = (value) => setParticipants(Array.isArray(value) ? value : []);
    const handleStrokeStart = ({ stroke, senderSocketId } = {}) => {
      if (!stroke?.id || senderSocketId === socket.id) return;
      if (strokeById(strokesRef.current, stroke.id)) return;
      strokesRef.current.push(stroke);
      redoStackRef.current = [];
      setRevision((value) => value + 1);
      const rect = canvasRef.current?.getBoundingClientRect();
      const context = canvasRef.current?.getContext('2d');
      if (context && rect) paintStroke(context, stroke, rect.width, rect.height);
    };
    const handleStrokePoints = ({ strokeId, points, senderSocketId } = {}) => {
      if (senderSocketId === socket.id || !Array.isArray(points)) return;
      const stroke = strokeById(strokesRef.current, strokeId);
      const rect = canvasRef.current?.getBoundingClientRect();
      const context = canvasRef.current?.getContext('2d');
      if (!stroke || !context || !rect) return;
      for (const point of points) {
        const previous = stroke.points[stroke.points.length - 1];
        stroke.points.push(point);
        paintLiveSegment(context, stroke, previous, point, rect.width, rect.height);
      }
    };
    const handleStrokeEnd = ({ strokeId } = {}) => {
      const stroke = strokeById(strokesRef.current, strokeId);
      if (!stroke) return;
      stroke.complete = true;
      if (!undoStackRef.current.includes(strokeId)) undoStackRef.current.push(strokeId);
      redoStackRef.current = [];
      setRevision((value) => value + 1);
    };
    const handleUndo = ({ strokeId } = {}) => {
      const stroke = strokeById(strokesRef.current, strokeId);
      if (!stroke) return;
      stroke.active = false;
      undoStackRef.current = undoStackRef.current.filter((id) => id !== strokeId);
      redoStackRef.current.push(strokeId);
      redraw();
      setRevision((value) => value + 1);
    };
    const handleRedo = ({ strokeId } = {}) => {
      const stroke = strokeById(strokesRef.current, strokeId);
      if (!stroke) return;
      stroke.active = true;
      redoStackRef.current = redoStackRef.current.filter((id) => id !== strokeId);
      undoStackRef.current.push(strokeId);
      redraw();
      setRevision((value) => value + 1);
    };
    const handleClear = () => {
      strokesRef.current = [];
      undoStackRef.current = [];
      redoStackRef.current = [];
      activePointerRef.current = null;
      pendingPointsRef.current = [];
      clearTimeout(flushTimerRef.current);
      flushTimerRef.current = null;
      redraw();
      setRevision((value) => value + 1);
    };
    const handleError = (payload) => {
      activePointerRef.current = null;
      pendingPointsRef.current = [];
      clearTimeout(flushTimerRef.current);
      flushTimerRef.current = null;
      setError(payload?.message || 'The drawing operation could not be completed.');
      socket.emit('canvas:chat:join', { conversationType, conversationId }, (result) => {
        if (!active || !result?.ok) return;
        strokesRef.current = result.strokes || [];
        undoStackRef.current = result.undoStack || [];
        redoStackRef.current = result.redoStack || [];
        setParticipants(result.participants || []);
        setError('');
        setReady(true);
        setRevision((value) => value + 1);
        redraw();
      });
    };
    const handleConnectError = () => setError('Could not connect to the real-time drawing server.');
    const handleDisconnect = () => {
      setReady(false);
      setError('Connection lost. Reconnecting to the shared canvas…');
      activePointerRef.current = null;
      pendingPointsRef.current = [];
      clearTimeout(flushTimerRef.current);
      flushTimerRef.current = null;
    };
    const handleRevoked = ({ groupId } = {}) => {
      if (conversationType !== 'group' || String(groupId) !== conversationId) return;
      activePointerRef.current = null;
      setReady(false);
      setError('You no longer have access to this group canvas.');
    };

    socket.on('connect', emitJoin);
    socket.on('disconnect', handleDisconnect);
    socket.on('canvas:chat:revoked', handleRevoked);
    socket.on('connect_error', handleConnectError);
    socket.on('canvas:chat:participants', handleParticipants);
    socket.on('canvas:chat:stroke:start', handleStrokeStart);
    socket.on('canvas:chat:stroke:points', handleStrokePoints);
    socket.on('canvas:chat:stroke:end', handleStrokeEnd);
    socket.on('canvas:chat:undo', handleUndo);
    socket.on('canvas:chat:redo', handleRedo);
    socket.on('canvas:chat:clear', handleClear);
    socket.on('canvas:chat:error', handleError);
    if (socket.connected) emitJoin();

    return () => {
      active = false;
      socket.emit('canvas:chat:leave');
      clearTimeout(flushTimerRef.current);
      socket.off('connect', emitJoin);
      socket.off('disconnect', handleDisconnect);
      socket.off('canvas:chat:revoked', handleRevoked);
      socket.off('connect_error', handleConnectError);
      socket.off('canvas:chat:participants', handleParticipants);
      socket.off('canvas:chat:stroke:start', handleStrokeStart);
      socket.off('canvas:chat:stroke:points', handleStrokePoints);
      socket.off('canvas:chat:stroke:end', handleStrokeEnd);
      socket.off('canvas:chat:undo', handleUndo);
      socket.off('canvas:chat:redo', handleRedo);
      socket.off('canvas:chat:clear', handleClear);
      socket.off('canvas:chat:error', handleError);
    };
  }, [conversation?.id, conversation?.type, redraw]);

  const pointerPoint = useCallback((event) => {
    const rect = canvasRef.current?.getBoundingClientRect();
    if (!rect?.width || !rect.height) return null;
    return {
      x: Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width)),
      y: Math.max(0, Math.min(1, (event.clientY - rect.top) / rect.height)),
    };
  }, []);

  function flushPendingPoints() {
    const active = activePointerRef.current;
    const points = pendingPointsRef.current;
    pendingPointsRef.current = [];
    if (!active || !points.length) return;
    for (let index = 0; index < points.length; index += 64) {
      getSocket()?.emit('canvas:chat:stroke:points', {
        strokeId: active.stroke.id,
        points: points.slice(index, index + 64),
      });
    }
  }

  function startStroke(event) {
    if (!ready || !event.isPrimary) return;
    event.preventDefault();
    const point = pointerPoint(event);
    if (!point) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    const stroke = {
      id: `${currentUser?.id || 'user'}:${crypto.randomUUID()}`,
      userId: currentUser?.id,
      tool,
      color,
      size: brushSize,
      points: [point],
      active: true,
      complete: false,
    };
    strokesRef.current.push(stroke);
    redoStackRef.current = [];
    activePointerRef.current = { pointerId: event.pointerId, stroke };
    pendingPointsRef.current = [];
    redraw();
    getSocket()?.emit('canvas:chat:stroke:start', {
      strokeId: stroke.id,
      tool: stroke.tool,
      color: stroke.color,
      size: stroke.size,
      point,
    }, (result) => {
      if (result?.ok) return;
      if (activePointerRef.current?.stroke.id === stroke.id) activePointerRef.current = null;
      pendingPointsRef.current = [];
      clearTimeout(flushTimerRef.current);
      flushTimerRef.current = null;
      strokesRef.current = strokesRef.current.filter((item) => item.id !== stroke.id);
      setError(result?.error || 'Could not start this drawing stroke.');
      redraw();
    });
  }

  function continueStroke(event) {
    const active = activePointerRef.current;
    if (!active || active.pointerId !== event.pointerId) return;
    event.preventDefault();
    const canvas = canvasRef.current;
    const rect = canvas?.getBoundingClientRect();
    const context = canvas?.getContext('2d');
    if (!rect || !context) return;
    const events = event.nativeEvent?.getCoalescedEvents?.() || [event];
    for (const nativeEvent of events) {
      const point = pointerPoint(nativeEvent);
      if (!point) continue;
      const previous = active.stroke.points[active.stroke.points.length - 1];
      active.stroke.points.push(point);
      pendingPointsRef.current.push(point);
      paintLiveSegment(context, active.stroke, previous, point, rect.width, rect.height);
    }
    if (pendingPointsRef.current.length && !flushTimerRef.current) {
      flushTimerRef.current = setTimeout(() => {
        flushTimerRef.current = null;
        flushPendingPoints();
      }, 20);
    }
  }

  function finishStroke(event) {
    const active = activePointerRef.current;
    if (!active || active.pointerId !== event.pointerId) return;
    clearTimeout(flushTimerRef.current);
    flushTimerRef.current = null;
    flushPendingPoints();
    activePointerRef.current = null;
    active.stroke.complete = true;
    getSocket()?.emit('canvas:chat:stroke:end', { strokeId: active.stroke.id });
  }

  function requestHistoryAction(action) {
    if (!ready) return;
    getSocket()?.emit(`canvas:chat:${action}`);
  }

  function clearCanvas() {
    if (!ready || !strokesRef.current.length) return;
    if (window.confirm('Clear the shared drawing for everyone?')) {
      getSocket()?.emit('canvas:chat:clear');
    }
  }

  return (
    <div className="qc-draw-together-backdrop" role="presentation" onMouseDown={(event) => {
      if (event.target === event.currentTarget) onClose();
    }}>
      <section className="qc-draw-together" role="dialog" aria-modal="true" aria-label="Draw Together">
        <header className="qc-draw-together-header">
          <div>
            <h2>Draw Together</h2>
            <p>{title || 'Shared conversation canvas'}</p>
          </div>
          <button type="button" className="qc-draw-together-close" onClick={onClose} aria-label="Close drawing canvas">
            <X size={20} />
          </button>
        </header>
        <div className="qc-draw-together-participants" aria-live="polite">
          {participants.map((participant) => (
            <span className="qc-draw-together-participant" key={participant.id}>
              <span className={`qc-draw-together-presence${participant.isDrawing ? ' drawing' : ''}`} />
              {String(participant.id) === String(currentUser?.id) ? 'You' : participant.name}
              {participant.isDrawing ? ' · drawing' : ''}
            </span>
          ))}
          {!participants.length && <span>{ready ? 'You are the first participant' : 'Connecting…'}</span>}
        </div>
        {error && <p className="qc-draw-together-error" role="status">{error}</p>}
        <canvas
          ref={canvasRef}
          className="qc-draw-together-canvas"
          data-revision={revision}
          aria-label="Shared drawing canvas"
          onPointerDown={startStroke}
          onPointerMove={continueStroke}
          onPointerUp={finishStroke}
          onPointerCancel={finishStroke}
        />
        <div className="qc-draw-together-toolbar" aria-label="Drawing tools">
          <div className="qc-draw-together-tool-row">
            <button type="button" className={tool === 'pen' ? 'active' : ''} onClick={() => setTool('pen')} disabled={!ready}>
              <PenLine size={17} />Pen
            </button>
            <button type="button" className={tool === 'eraser' ? 'active' : ''} onClick={() => setTool('eraser')} disabled={!ready}>
              <Eraser size={17} />Eraser
            </button>
            <button type="button" onClick={() => requestHistoryAction('undo')} disabled={!ready || !undoStackRef.current.length}>
              <Undo2 size={17} />Undo
            </button>
            <button type="button" onClick={() => requestHistoryAction('redo')} disabled={!ready || !redoStackRef.current.length}>
              <Redo2 size={17} />Redo
            </button>
            <button type="button" onClick={clearCanvas} disabled={!ready || !strokesRef.current.length}>
              <Trash2 size={17} />Clear
            </button>
          </div>
          <div className="qc-draw-together-color-row" role="group" aria-label="Pen color">
            {COLORS.map((item) => (
              <button
                key={item.value}
                type="button"
                className={`qc-draw-together-color${color === item.value ? ' active' : ''}`}
                style={{ backgroundColor: item.value }}
                aria-label={item.label}
                aria-pressed={color === item.value}
                onClick={() => setColor(item.value)}
              />
            ))}
            <label className="qc-draw-together-custom-color" title="Custom color">
              <input
                type="color"
                aria-label="Custom pen color"
                value={customColor}
                onChange={(event) => {
                  setCustomColor(event.target.value);
                  setColor(event.target.value);
                }}
              />
            </label>
            <label className="qc-draw-together-size">
              {tool === 'eraser' ? 'Eraser size' : 'Brush size'}
              <input
                type="range"
                min="0.004"
                max="0.04"
                step="0.001"
                value={brushSize}
                onChange={(event) => setBrushSize(Number(event.target.value))}
                aria-label={tool === 'eraser' ? 'Eraser size' : 'Brush size'}
              />
            </label>
          </div>
        </div>
      </section>
    </div>
  );
}
