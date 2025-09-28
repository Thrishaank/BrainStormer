export type Pose = { position:[number,number,number], quaternion:[number,number,number,number] };
export type NoteDoc = {
  text: string;
  color: string;
  pose: { position: [number, number, number]; quaternion: [number, number, number, number] };
  size: number; // meters
  votes: number;
  createdAt?: any; updatedAt?: any;
  fromAI?: boolean; 
};
export type EdgeDoc = { from:string; to:string; weight:number; createdAt?: any };
