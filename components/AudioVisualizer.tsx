import React, { useEffect, useRef } from 'react';

interface Props {
  isActive: boolean;
  volume: number; // 0.0 to 1.0 representing current audio amplitude
}

const AudioVisualizer: React.FC<Props> = ({ isActive, volume }) => {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    let animationId: number;
    let time = 0;

    const draw = () => {
      const width = canvas.width;
      const height = canvas.height;
      const centerY = height / 2;

      ctx.clearRect(0, 0, width, height);

      if (!isActive) {
        // Idle state: gentle breathing line
        ctx.beginPath();
        ctx.strokeStyle = 'rgba(34, 197, 94, 0.3)'; // Green-500 low opacity
        ctx.lineWidth = 2;
        ctx.moveTo(0, centerY);
        for (let x = 0; x < width; x++) {
            ctx.lineTo(x, centerY + Math.sin(x * 0.02 + time * 0.002) * 2);
        }
        ctx.stroke();
        time += 16;
        animationId = requestAnimationFrame(draw);
        return;
      }

      // Active state: reacting to volume
      // Draw multiple waves
      const colors = ['rgba(34, 197, 94, 0.8)', 'rgba(21, 128, 61, 0.5)', 'rgba(134, 239, 172, 0.5)'];
      
      colors.forEach((color, i) => {
        ctx.beginPath();
        ctx.strokeStyle = color;
        ctx.lineWidth = 2;
        
        const offset = i * 20;
        const amplitude = (volume * 100) + 10; // Minimum amplitude + volume influence
        const frequency = 0.02 + (i * 0.01);
        const speed = 0.05 + (i * 0.01);

        ctx.moveTo(0, centerY);
        for (let x = 0; x < width; x++) {
          const y = centerY + Math.sin(x * frequency + time * speed + offset) * amplitude * Math.sin(x / width * Math.PI);
          ctx.lineTo(x, y);
        }
        ctx.stroke();
      });

      time += 1;
      animationId = requestAnimationFrame(draw);
    };

    draw();

    return () => cancelAnimationFrame(animationId);
  }, [isActive, volume]);

  return (
    <canvas 
      ref={canvasRef} 
      width={300} 
      height={100} 
      className="w-full h-24 rounded-lg bg-green-50/50 backdrop-blur-sm"
    />
  );
};

export default AudioVisualizer;
