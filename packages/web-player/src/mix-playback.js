// A mix is an append-only recording, not a live broadcast to catch up with.
export function mixHlsConfig(position=0){
 return {enableWorker:false,startPosition:position,maxBufferLength:30,maxMaxBufferLength:60,
  liveSyncDuration:7200,liveMaxLatencyDuration:14400,maxLiveSyncPlaybackRate:1};
}
export function playbackTimeline(audio,track){
 const duration=track?.mixId&&Number.isFinite(track.duration)&&track.duration>0?track.duration:Number.isFinite(audio.duration)?audio.duration:track?.duration??0;
 const available=track?.mixId?(audio.seekable?.length?Math.min(duration,audio.seekable.end(audio.seekable.length-1)):0):duration;
 return {duration,available,position:Math.max(0,audio.currentTime||0)};
}
