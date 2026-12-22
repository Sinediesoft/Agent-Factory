import * as THREE from 'three';
import {factoryFloor} from './config.js';
import {moduleBase} from './wire-layout.js';

const routes = {main:'#82dfd4', branch:'#ffd064', ring:'#c5b8e9', dock:'#87bcae'};

// The texture and placement ray use the same X/Z axes and metre scale.
export function makeFactoryFloor(renderer,{width,depth}=factoryFloor) {
  const resolution=24;
  const sheet=document.createElement('canvas');
  sheet.width=width*resolution; sheet.height=depth*resolution;
  const ctx=sheet.getContext('2d');
  ctx.translate(sheet.width/2,sheet.height/2);
  ctx.scale(resolution,resolution);
  const surface=ctx.createLinearGradient(-width/2,-depth/2,width/2,depth/2);
  surface.addColorStop(0,'#1a334b');
  surface.addColorStop(1,'#122337');
  ctx.fillStyle=surface;
  ctx.fillRect(-width/2,-depth/2,width,depth);
  // Engraved panel joints and recessed fasteners are painted at floor scale.
  const plate=5;
  for(let z=-depth/2;z<depth/2;z+=plate) {
    for(let x=-width/2;x<width/2;x+=plate) {
      ctx.lineWidth=.065;ctx.strokeStyle='#0e1c2e';
      ctx.strokeRect(x+.08,z+.08,plate-.16,plate-.16);
      ctx.lineWidth=.035;ctx.strokeStyle='#426887';
      ctx.beginPath();ctx.moveTo(x+.12,z+plate-.12);ctx.lineTo(x+.12,z+.12);ctx.lineTo(x+plate-.12,z+.12);ctx.stroke();
      for(const inset of [.30,plate-.30]) {
        ctx.beginPath();ctx.arc(x+inset,z+inset,.08,0,Math.PI*2);
        ctx.fillStyle='#253234';ctx.fill();
        ctx.beginPath();ctx.arc(x+inset,z+inset,.08,0,Math.PI);
        ctx.lineWidth=.032;ctx.strokeStyle='#72817b';ctx.stroke();
      }
    }
  }
  // Registration crosses indicate plant coordinates without obscuring the rails.
  ctx.strokeStyle='#6c7d78';ctx.lineWidth=.05;
  for(let x=-Math.floor(width/20)*10;x<width/2;x+=10) for(let z=-Math.floor(depth/20)*10;z<depth/2;z+=10) {
    ctx.beginPath();
    ctx.moveTo(x-.32,z);ctx.lineTo(x+.32,z);
    ctx.moveTo(x,z-.32);ctx.lineTo(x,z+.32);ctx.stroke();
  }
  // Graduations at the boundary remain visible without crossing the station footprints.
  ctx.lineWidth=.085;ctx.strokeStyle='#a5aca1';
  ctx.strokeRect(-width/2+.28,-depth/2+.28,width-.56,depth-.56);
  ctx.fillStyle='#b7bdb1';ctx.font='bold .54px monospace';ctx.textAlign='center';
  const xEdge=Math.floor((width/2-1)/2)*2, zEdge=Math.floor((depth/2-2)/10)*10;
  for(let x=-xEdge;x<=xEdge;x+=2) {
    const major=x%10===0, size=major?.55:.22;
    ctx.fillRect(x,-depth/2+.3,.055,size);ctx.fillRect(x,depth/2-.3-size,.055,size);
    if(major) ctx.fillText('X '+x,x,depth/2-1.02);
  }
  ctx.textAlign='left';
  for(let z=-zEdge;z<=zEdge;z+=10) ctx.fillText('Z '+z,-width/2+.65,z-.2);
  for(const x of [-1,1]) for(const z of [-1,1]) {
    const cx=x*(width/2-.32), cz=z*(depth/2-.32);
    ctx.strokeStyle='#e6a06a';ctx.lineWidth=.2;ctx.beginPath();
    ctx.moveTo(cx-x*2.2,cz);ctx.lineTo(cx,cz);ctx.lineTo(cx,cz-z*2.2);ctx.stroke();
    ctx.fillStyle='#d49461';
    for(let stripe=0;stripe<4;stripe++){
      const sx=cx-x*(2.7+stripe*.48);
      ctx.beginPath();ctx.moveTo(sx,cz-z*.08);ctx.lineTo(sx-x*.25,cz-z*.08);
      ctx.lineTo(sx+x*.05,cz-z*.46);ctx.lineTo(sx+x*.30,cz-z*.46);ctx.closePath();ctx.fill();
    }
  }
  const texture=new THREE.CanvasTexture(sheet);
  texture.colorSpace=THREE.SRGBColorSpace;
  texture.anisotropy=Math.min(8,renderer.capabilities.getMaxAnisotropy());
  const floor=new THREE.Mesh(new THREE.PlaneGeometry(width,depth),new THREE.MeshStandardMaterial({map:texture,roughness:.95}));
  floor.rotation.x=-Math.PI/2;floor.position.y=-.08;floor.receiveShadow=true;
  return floor;
}

export function lightTrack(track) {
  const accents={'Track_main_accent':routes.main,'Track_branch_accent':routes.branch,
    'Track_area_accent':routes.ring,'Track_dock_accent':routes.dock};
  track.traverse(node=>{
    if(!node.isMesh) return;
    node.castShadow=true;node.receiveShadow=true;
    const color=accents[node.name];
    if(color) {
      node.material.color.set(color);node.material.emissive.set(color);node.material.emissiveIntensity=.9;
    } else if(node.material.name==='track-steel') {
      node.material.emissive.set('#718b9c');node.material.emissiveIntensity=.19;
    }
  });
}

export function armColor(id) {
  const colors=['#59d5ca','#ffad72','#cdb0ff','#9de792','#ffe36b'];
  return colors[(Number(id.slice(1))-1)%colors.length];
}

export function createRailMap(canvas,guides) {
  const ctx=canvas.getContext('2d');
  const layer=paths=>{
    const path=new Path2D();
    for(const [start,...points] of paths) {
      path.moveTo(...start);
      for(const point of points) path.lineTo(...point);
    }
    return path;
  };
  const lines=guides.map(([color,paths])=>[color,layer(paths)]);
  const grid=layer([
    ...[-30,-20,-10,0,10,20,30].map(x=>[[x,-25],[x,25]]),
    ...[-20,-10,0,10,20].map(z=>[[-32.5,z],[32.5,z]])
  ]);
  let drawnConfig,drawnTick;
  return function drawMap(config,state,activeId) {
    const w=canvas.clientWidth,h=canvas.clientHeight;
    if(!w||!h) return;
    const ratio=Math.min(window.devicePixelRatio||1,2);
    const pw=Math.round(w*ratio),ph=Math.round(h*ratio);
    if(canvas.width!==pw||canvas.height!==ph) {canvas.width=pw;canvas.height=ph;}
    else if(config===drawnConfig && state.tick===drawnTick) return;
    drawnConfig=config;drawnTick=state.tick;
    ctx.setTransform(1,0,0,1,0,0);ctx.clearRect(0,0,pw,ph);
    const scale=Math.min((pw-8*ratio)/factoryFloor.width,(ph-6*ratio)/factoryFloor.depth);
    ctx.setTransform(scale,0,0,scale,pw/2,ph/2);
    ctx.lineWidth=.34;ctx.strokeStyle='#48584e';ctx.stroke(grid);
    ctx.lineWidth=Math.max(.52,.75*ratio/scale);
    for(const [color,path] of lines) {ctx.strokeStyle=color;ctx.stroke(path);}
    for(const [id,s] of Object.entries(config.stations)) {
      ctx.save();ctx.translate(s.x,s.z);ctx.rotate(-(s.yaw??0));
      ctx.fillStyle=id===activeId?routes.branch:'#abc3ce';
      ctx.fillRect(-moduleBase.width/2,-moduleBase.depth/2,moduleBase.width,moduleBase.depth);
      ctx.restore();
    }
    for(const arm of Object.values(state.arms)) {
      const [x,z]=arm.position;
      const r=2.15;
      ctx.beginPath();
      if(arm.id==='R1'){
        ctx.moveTo(x,z-r);ctx.lineTo(x+r,z+r);ctx.lineTo(x-r,z+r);
      }else if(arm.id==='R2'){
        ctx.moveTo(x,z-r);ctx.lineTo(x+r,z);ctx.lineTo(x,z+r);ctx.lineTo(x-r,z);
      }else ctx.rect(x-r*.8,z-r*.8,r*1.6,r*1.6);
      ctx.closePath();
      ctx.fillStyle=armColor(arm.id);ctx.fill();
      ctx.lineWidth=.4;ctx.strokeStyle='#071219';ctx.stroke();
    }
  };
}
