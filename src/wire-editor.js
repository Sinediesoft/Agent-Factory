import {railModel} from './rail-model.js';

// Keep the original WIRE spur entry point on the same geometry as editable track modules.
export function makeWireSpur(socket,layout){
  const [x,z]=socket.entry,dx=socket.railEnd[0]-x,dz=socket.railEnd[1]-z;
  const shape={type:'dock',paths:[[[0,0],[0,Math.hypot(dx,dz)]]]};
  const group=railModel(shape,null,layout);
  group.name='WIRE-Spur-'+socket.id;
  group.position.set(x,0,z);group.rotation.y=Math.atan2(dx,dz);
  return group;
}
