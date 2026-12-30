export const devicePlayer = {
  baseUrl: "https://localhost/",
  html: `<!doctype html>
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:">
<style>
body {margin:0;display:grid;place-items:center;height:100vh;overflow:hidden}
canvas {touch-action:none;user-select:none;-webkit-touch-callout:none}
</style>
<canvas></canvas>
<script>
const screenView=document.querySelector('canvas'), context=screenView.getContext('2d');
const send=data=>window.ReactNativeWebView.postMessage(JSON.stringify(data));
let decoder, width, height, pointer, lastMove=0, failed=false, first=true, behindSince;
function fit(){
  const scale=Math.min(innerWidth/screenView.width,innerHeight/screenView.height);
  screenView.style.width=screenView.width*scale+'px';
  screenView.style.height=screenView.height*scale+'px';
}
addEventListener('resize',fit);
function draw(image,w,h){
  if(screenView.width!==w||screenView.height!==h){
    screenView.width=w;
    screenView.height=h;
    fit();
  }
  context.drawImage(image,0,0);
  if(first){first=false;send('drawn')}
}
function fallback(){
  if(!failed){failed=true;send('stills')}
}
function receive({data}){
  const e=JSON.parse(data);
  if(e.kind==='still'){
    if(!failed||!width){width=e.width;height=e.height}
    const image=new Image();
    image.onload=()=>draw(image,image.width,image.height);
    image.src='data:image/jpeg;base64,'+e.data;
    return;
  }
  if(failed)return;
  try{
    if(e.kind==='video'){
      width=e.width;height=e.height;
      decoder?.close();
      behindSince=undefined;
      decoder=new VideoDecoder({output:frame=>{
        try{draw(frame,frame.displayWidth,frame.displayHeight)}finally{frame.close()}
      },error:fallback});
      decoder.configure({codec:e.codec,optimizeForLatency:true});
    }else if(e.kind==='frame'){
      if(!decoder)return;
      // A decoder that is starting up, or was in the background, falls behind for a moment and catches up.
      if(decoder.decodeQueueSize<=12)behindSince=undefined;
      else if(performance.now()-(behindSince??=performance.now())>2000)return fallback();
      const bytes=Uint8Array.from(atob(e.data),c=>c.charCodeAt(0));
      decoder.decode(new EncodedVideoChunk({type:e.key?'key':'delta',timestamp:e.timestamp,data:bytes}));
    }
  }catch{fallback()}
}
document.addEventListener('message',receive);
window.addEventListener('message',e=>{if(e.target===window)receive(e)});
function touch(e,action){
  const rect=screenView.getBoundingClientRect();
  const point=(v,size)=>Math.min(size-1,Math.max(0,Math.floor(v*size)));
  send({action,x:point((e.clientX-rect.left)/rect.width,width||screenView.width),
    y:point((e.clientY-rect.top)/rect.height,height||screenView.height)});
}
screenView.onpointerdown=e=>{
  if(first||pointer!==undefined)return;
  pointer=e.pointerId;
  screenView.setPointerCapture(pointer);
  touch(e,'down');
};
screenView.onpointermove=e=>{
  if(e.pointerId!==pointer||e.timeStamp-lastMove<25)return;
  lastMove=e.timeStamp;
  touch(e,'move');
};
screenView.onpointerup=screenView.onpointercancel=screenView.onlostpointercapture=e=>{
  if(pointer===e.pointerId){pointer=undefined;touch(e,'up')}
};
send('ready');
</script>`,
};
