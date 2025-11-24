export interface Message {
  role: 'user' | 'model' | 'system';
  text: string;
  timestamp: Date;
}

export interface AudioVisualizerProps {
  isPlaying: boolean;
  volume: number; // 0 to 1
}
