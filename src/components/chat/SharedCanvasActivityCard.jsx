import { useCallback, useEffect, useRef, useState } from 'react';
import { ExternalLink, PenTool } from 'lucide-react';
import { getSocket } from '../../api/socket.js';
import { paintLiveSegment, paintStroke } from '../../utils/storyDrawing.js';

function findStroke(strokes, strokeId) {
  return strokes.find((stroke) => stroke.id === strokeId);
}

export default function SharedCanvasActivityCard({ conversation, onOpenCanvas }) {
  const canvasRef = useRef(null);
  const strokesRef = useRef([]);
  const [activity, setActivity] = useState(null);
  const hasActivity = Boolean(activity?.participants?.length);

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
  }, [hasActivity, redraw]);

  useEffect(() => {
    strokesRef.current = [];
    setActivity(null);
    redraw();
    const socket = getSocket();
    if (!socket) return undefined;
    const conversationType = conversation?.type;
    const conversationId = String(conversation?.id || '');
    let active = true;

    function matches(payload) {
      return (
        payload?.conversationType === conversationType &&
        String(payload?.conversationId || '') === conversationId
      );
    }

    function applyState(payload) {
      if (!active || !matches(payload)) return;
      if (!payload.active) {
        strokesRef.current = [];
        setActivity(null);
        redraw();
        return;
      }
      if (Array.isArray(payload.strokes)) {
        strokesRef.current = payload.strokes;
        requestAnimationFrame(redraw);
      }
      setActivity({
        participants: Array.isArray(payload.participants) ? payload.participants : [],
      });
    }

    function handleActivity(payload) {
      if (!active || !matches(payload)) return;
      if (payload.kind === 'state') {
        applyState(payload);
        return;
      }
      if (payload.kind === 'participants') {
        const participants = Array.isArray(payload.participants) ? payload.participants : [];
        if (!payload.active || participants.length === 0) {
          strokesRef.current = [];
          setActivity(null);
          redraw();
          return;
        }
        setActivity({ participants });
        return;
      }
      if (payload.kind !== 'operation') return;

      const { operation, data = {} } = payload;
      if (operation === 'stroke:start') {
        if (!data.stroke?.id || findStroke(strokesRef.current, data.stroke.id)) return;
        strokesRef.current.push(data.stroke);
        const rect = canvasRef.current?.getBoundingClientRect();
        const context = canvasRef.current?.getContext('2d');
        if (context && rect) paintStroke(context, data.stroke, rect.width, rect.height);
      } else if (operation === 'stroke:points') {
        const stroke = findStroke(strokesRef.current, data.strokeId);
        const rect = canvasRef.current?.getBoundingClientRect();
        const context = canvasRef.current?.getContext('2d');
        if (!stroke || !Array.isArray(data.points) || !context || !rect) return;
        for (const point of data.points) {
          const previous = stroke.points[stroke.points.length - 1];
          stroke.points.push(point);
          paintLiveSegment(context, stroke, previous, point, rect.width, rect.height);
        }
      } else if (operation === 'undo' || operation === 'redo') {
        const stroke = findStroke(strokesRef.current, data.strokeId);
        if (!stroke) return;
        stroke.active = operation === 'redo';
        redraw();
      } else if (operation === 'clear') {
        strokesRef.current = [];
        redraw();
      }
    }

    function requestActivity() {
      if (!socket.connected) return;
      socket.emit('canvas:chat:activity:request', { conversationType, conversationId }, (result) => {
        if (active && result?.ok) applyState(result);
      });
    }

    function handleDisconnect() {
      strokesRef.current = [];
      setActivity(null);
      redraw();
    }

    socket.on('canvas:chat:activity', handleActivity);
    socket.on('connect', requestActivity);
    socket.on('disconnect', handleDisconnect);
    if (socket.connected) requestActivity();

    return () => {
      active = false;
      socket.off('canvas:chat:activity', handleActivity);
      socket.off('connect', requestActivity);
      socket.off('disconnect', handleDisconnect);
    };
  }, [conversation?.id, conversation?.type, redraw]);

  if (!activity?.participants?.length) return null;

  const visibleParticipants = activity.participants.slice(0, 5);
  const additionalCount = activity.participants.length - visibleParticipants.length;

  return (
    <article className="qc-shared-canvas-card" aria-label="Active shared canvas">
      <header className="qc-shared-canvas-heading">
        <div className="qc-shared-canvas-title">
          <PenTool size={17} aria-hidden="true" />
          <strong>Shared Canvas</strong>
        </div>
        <span className="qc-shared-canvas-active">Active</span>
      </header>
      <canvas
        ref={canvasRef}
        className="qc-shared-canvas-preview"
        aria-label="Live preview of the shared canvas"
      />
      <div className="qc-shared-canvas-presence">
        <div className="qc-shared-canvas-presence-heading">
          <strong>Currently drawing</strong>
          <span>{activity.participants.length} {activity.participants.length === 1 ? 'person' : 'people'} online</span>
        </div>
        <div className="qc-shared-canvas-names">
          {visibleParticipants.map((participant) => (
            <span className="qc-shared-canvas-name" key={participant.id}>{participant.name}</span>
          ))}
          {additionalCount > 0 && <span className="qc-shared-canvas-name">+{additionalCount} more</span>}
        </div>
      </div>
      <button type="button" className="qc-shared-canvas-open" onClick={onOpenCanvas}>
        <ExternalLink size={17} aria-hidden="true" />
        Open Canvas
      </button>
    </article>
  );
}
