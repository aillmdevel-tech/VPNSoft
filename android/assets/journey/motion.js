(() => {
  "use strict";
  const piece=document.getElementById("prince");
  const rig=piece.querySelector(".prince-rig");
  const turn=rig.querySelector(".pr-turn");
  const face=rig.querySelector(".pr-face");
  const byPhase={home:"home",travel:"travel",connected:"arrival",return:"return"};
  const media=matchMedia("(prefers-reduced-motion: reduce)");
  const poses={};
  for (const node of rig.querySelectorAll(".pr-pose")) {
    const scarf=node.querySelector(".pr-scarf");
    const image=scarf.querySelector("img");
    const canvas=document.createElement("canvas");
    canvas.width=220;
    canvas.height=210;
    scarf.appendChild(canvas);
    poses[node.dataset.pose]={node,head:node.querySelector(".pr-head"),scarf,image,canvas,
      ctx:canvas.getContext("2d"),native:Number(node.dataset.face)};
  }
  // Neck and free end of the scarf in each original 440 x 420 felt cutout.
  const pins={home:[168,38],travel:[252,61],arrival:[178,49],return:[183,342]};
  // Collar positions in the felt cutouts, relative to their common planted foot.
  const collars={home:[168,192],travel:[252,159],arrival:[178,194],return:[183,184]};
  const mobile=()=>document.documentElement.dataset.platform==="android";
  const {sin,min,max,PI}=Math;
  let paused=true, visible=true, settings=false, token=0, last=0, clock=0, wind=0;
  let pose={crouch:0,air:0,phase:"home",heading:0}, energy=0, shown="", facing=1;
  let light={side:.5,day:1};
  let postureShear=0, postureHeight=1, activity=0, pace=0, headAngle=0, headSpeed=0;
  const cloth=new Float64Array(7), clothSpeed=new Float64Array(7);
  let breathPhase=0;
  let turnAngle=0, scarfTime=0, scarfPose="";
  let walkLegs;
  // Joint centres and tread point measured in the 440 × 420 travel drawing.
  const hip=[314,271], knee=[354,328], sole=[393,365];
  const thighLength=Math.hypot(knee[0]-hip[0],knee[1]-hip[1]);
  const shinLength=Math.hypot(sole[0]-knee[0],sole[1]-knee[1]);
  const thighRest=Math.atan2(knee[1]-hip[1],knee[0]-hip[0]);
  const shinRest=Math.atan2(sole[1]-knee[1],sole[0]-knee[0]);
  function prepareWalk() {
    const body=poses.travel.node.querySelector(".pr-body"), drawing=body.querySelector("img");
    function cut(points) {
      return "polygon("+points.map(([x,y])=>x/440*100+"% "+y/420*100+"%").join(",")+")";
    }
    body.style.setProperty("--coat-outline",cut([[0,0],[440,0],[440,255],[345,255],[338,253],[329,265],[320,282],[307,297],[290,312],[268,326],[231,335],[228,322],[185,323],[0,319]]));
    function joint(role, pivot, outline) {
      const layer=document.createElement("span"), image=drawing.cloneNode(false);
      layer.className="pr-walk-joint "+role;
      layer.style.transformOrigin=pivot[0]/440*100+"% "+pivot[1]/420*100+"%";
      image.style.clipPath=cut(outline);
      layer.append(image);
      return layer;
    }
    walkLegs=[0,1].map(index=>{
      const thigh=joint(index?"near":"far",hip,[[309,260],[334,257],[377,319],[377,326],[348,345],[319,316],[301,299]]);
      const shin=joint("shin",knee,[[339,336],[370,314],[382,324],[391,339],[432,329],[436,372],[353,378],[338,347]]);
      thigh.append(shin); body.before(thigh);
      return {thigh,shin};
    });
  }
  function strideLegs(angle, weight, bodyRise) {
    for(let side=0;side<2;side++) {
      const t=(angle/(2*PI)+side*.5)%1, support=.58;
      const u=t<support?t/support:(t-support)/(1-support);
      const sweep=Math.cos(PI*u)*(t<support?1:-1);
      const lift=t<support?0:28*sin(PI*u)**2;
      const x=(side?3:-3)+36*weight*sweep, y=114+bodyRise-weight*lift;
      const reach=Math.hypot(x,y);
      const bend=Math.acos(min(1,max(-1,(reach*reach+thighLength**2-shinLength**2)/(2*reach*thighLength))));
      const upper=Math.atan2(y,x)-bend;
      const lower=Math.atan2(y-thighLength*sin(upper),x-thighLength*Math.cos(upper));
      const thighAngle=upper-thighRest;
      walkLegs[side].thigh.style.transform="rotate("+thighAngle.toFixed(4)+"rad)";
      walkLegs[side].shin.style.transform="rotate("+(lower-shinRest-thighAngle).toFixed(4)+"rad)";
    }
  }
  function paintLight() {
    rig.style.setProperty("--light-angle",light.side*facing>0?"95deg":"265deg");
    rig.style.setProperty("--warm",(.42*max(0,light.day)).toFixed(3));
    rig.style.setProperty("--cool",(.38*max(0,.2-light.day)).toFixed(3));
    rig.style.setProperty("--dim",(1-.23*max(0,-light.day)).toFixed(3));
  }
  function choosePose() {
    const walking=mobile() && moving() && pose.phase!=="connected";
    const name=walking?"travel":byPhase[pose.phase] || "home";
    if(walking && !walkLegs)prepareWalk();
    const wasWalking=poses.travel.node.classList.contains("striding");
    if(walking!==wasWalking)poses.travel.node.classList.toggle("striding",walking);
    const item=poses[name];
    const nextFacing=pose.heading ? Math.sign(pose.heading)*item.native : facing;
    if (name!==shown) {
      if (shown && mobile() && moving()) {
        // Match the outgoing collar and boot, then settle into the new silhouette.
        const [oldX,oldY]=collars[shown], [newX,newY]=collars[name];
        const oldOffset=(oldX-220+(wasWalking?-94:0)+postureShear*(oldY-410))*facing;
        postureShear=(oldOffset/nextFacing-(newX-220)+(walking?94:0))/(newY-410);
        postureHeight=(postureHeight*(oldY-410)+(wasWalking?25:0)-(walking?25:0))/(newY-410);
      }
      // Keep the other felt cutouts off the stage, including their composited canvases.
      // Swapping a single subtree in one turn also handles back-to-back route changes.
      const next=poses[name].node;
      next.classList.add("on");
      face.textContent="";
      face.appendChild(next);
      shown=name;
    }
    facing=nextFacing;
    if (!mobile()) face.style.transform="scaleX("+facing+")";
    return item;
  }
  function moving() {
    return visible && !piece.parentElement.hidden && !paused && !settings && !media.matches && !document.hidden;
  }
  function rest() {
    const item=choosePose();
    postureShear=0; postureHeight=1; headAngle=0; headSpeed=0; activity=0;
    if (mobile()) {
      cloth.fill(0); clothSpeed.fill(0);
      turnAngle=facing===1 ? 0 : PI;
      face.style.transform="scaleX("+facing+")";
      scarfPose="";
    }
    item.node.style.transform="";
    item.head.style.transform="";
    item.scarf.classList.remove("woven");
    turn.style.transform="";
    paintLight();
  }
  function drawScarf(item, android=false) {
    if (!item.ctx || !item.image.complete || !item.image.naturalWidth) return;
    const [neck,tip]=pins[shown];
    const c=item.ctx,w=item.canvas.width,h=item.canvas.height;
    const strength=8+3*sin(clock*.74)+2*sin(clock*1.16+1.8)+9*energy;
    const bend=x=>{
      const u=min(1,max(0,(2*x-neck)/(tip-neck)));
      if (android) {
        const index=u*(cloth.length-1), i=min(cloth.length-2,Math.floor(index)), t=index-i;
        const before=cloth[max(0,i-1)], after=cloth[min(cloth.length-1,i+2)];
        const a=cloth[i], b=cloth[i+1];
        return .5*(a+(b-a)*t+(t*(1-t))*((1-t)*(.5*(b-before)-(b-a))+t*((b-a)-.5*(after-a))));
      }
      return u*u*(strength*sin(wind-u*2.7)+2.4*sin(wind*1.62-u*3.8)+pose.air*7)*.5;
    };
    // Adjacent strips share their edge. The knot stays still and the wave reaches the tip last.
    c.clearRect(0,0,w,h);
    const start=android ? Math.max(0,Math.floor((Math.min(neck,tip)/2-15)/5)*5) : 0;
    const end=android ? Math.min(w,Math.max(neck,tip)/2+15) : w;
    for (let x=start;x<end;x+=5) {
      const y=bend(x),slope=(bend(x+5)-y)/5;
      c.setTransform(1,slope,0,1,x,y);
      c.drawImage(item.image,x*2,0,10,h*2,0,0,5,h);
    }
    c.resetTransform();
    item.scarf.classList.add("woven");
  }
  // The knot is pinned. Each section responds to its neighbour and the air;
  // the loose end carries on moving as the boots touch down.
  function advanceCloth(dt, turnSpeed) {
    const count=Math.max(1,Math.ceil(dt*120)), h=dt/count;
    const gust=7+3*sin(clock*.67)+1.5*sin(clock*1.07+.8)+4*activity;
    for(let step=0;step<count;step++) {
      for(let i=cloth.length-1;i>0;i--) {
        const u=i/(cloth.length-1);
        const airflow=gust*sin(wind-1.55*u)+1.8*sin(wind*1.68-2.9*u);
        const wake=(pose.rise||0)*10+turnSpeed*1.4-3*pose.crouch;
        const target=.35*cloth[i-1]+u*u*(airflow+wake);
        const rate=20-8*u;
        clothSpeed[i]+=(rate*rate*(target-cloth[i])-1.48*rate*clothSpeed[i])*h;
        cloth[i]+=clothSpeed[i]*h;
      }
    }
  }
  function animateMobile(dt) {
    clock+=dt;
    const item=choosePose();
    const lastTurn=turnAngle, targetTurn=facing===1 ? 0 : PI;
    turnAngle+=(targetTurn-turnAngle)*(-Math.expm1(-dt*14));
    const turnSpeed=dt ? min(1,max(-1,(turnAngle-lastTurn)/(dt*16))) : 0;
    face.style.transform="rotateY("+turnAngle.toFixed(4)+"rad)";
    const walking=item.node.classList.contains("striding");
    activity+=((walking?1:0)-activity)*(-Math.expm1(-dt*6));
    pace+=dt*(5.7+.48*sin(clock*.67))*(1-.76*pose.air);
    breathPhase+=dt*(1.45+.12*sin(clock*.29));
    wind+=dt*(2.9+.45*activity+.7*energy);
    const release=Math.exp(-dt*12);
    postureShear*=release;
    postureHeight=1+(postureHeight-1)*release;
    advanceCloth(dt,turnSpeed);
    const weight=activity*(1-pose.air)*(1-min(1,pose.crouch)), stride=sin(pace);
    const breath=(sin(breathPhase)+.17*sin(2*breathPhase-.6))*(1-.6*activity);
    const sway=.36*sin(clock*.78)+.22*sin(clock*.47+.7)+weight*1.65*stride-.8*turnSpeed;
    const bob=-.72*weight*stride*stride;
    // Centre the walking hips over the city's ground point; compensate torso lift in the planted leg.
    if(walking)strideLegs(pace,weight,-bob*4.2);
    const shift=walking?"translate(-21.36%,"+(5.95+bob).toFixed(3)+"%)":"translateY("+bob.toFixed(3)+"%)";
    item.node.style.transform=shift+" rotate("+sway.toFixed(2)+
      "deg) matrix(1,0,"+postureShear.toFixed(4)+","+((1+.005*breath)*postureHeight).toFixed(4)+",0,0)";
    const glance=-3.6*max(0,sin(clock*.44+.55*sin(clock*.21)))**4;
    const aim=glance+.85*breath-.7*sway+2.6*pose.air-2.2*pose.crouch+2*turnSpeed;
    // A critically damped neck retains its velocity across pose changes.
    const offset=headAngle-aim, impulse=headSpeed+11*offset, damping=Math.exp(-11*dt);
    headAngle=aim+(offset+impulse*dt)*damping;
    headSpeed=(headSpeed-11*impulse*dt)*damping;
    item.head.style.transform="rotate("+headAngle.toFixed(2)+"deg)";
    turn.style.transform="rotateY("+(2.5*sin(clock*.51)).toFixed(2)+"deg)";
    scarfTime+=dt;
    if (scarfTime>=1/30 || scarfPose!==shown) {
      drawScarf(item,true);
      scarfTime%=1/30;
      scarfPose=shown;
    }
  }
  function animate(tick) {
    token=0;
    if (!moving()) { rest(); return; }
    // Advance by elapsed time; a gust changes speed without skipping a phase.
    if (mobile()) {
      animateMobile(min(.05,max(0,(tick-last)/1000)));
      last=tick;
    } else if (tick-last>=1000/32) {
      const dt=min(.08,(tick-last)/1000);
      last=tick;
      clock+=dt;
      const item=choosePose(), stride=shown==="travel" || shown==="return";
      wind+=dt*(3.4+(stride?1:0)+1.8*energy);
      const breath=sin(clock*1.7), step=sin(clock*8);
      const sway=(stride?step*1.8:sin(clock*.92)*1.0)*(1-pose.air);
      const bob=stride ? -1.3*step*step : 0;
      item.node.style.transform="translateY("+bob.toFixed(2)+"%) rotate("+sway.toFixed(2)+
        "deg) scaleY("+(1+.008*breath).toFixed(4)+")";
      // Head, knot and coat inherit the same body movement; only the glance pivots at the collar.
      const glance=-4.5*max(0,sin(clock*.47+.5))**4;
      const nod=sin(clock*.93)*1.4+glance+(stride?step*1.3:0)+pose.air*3-pose.crouch*2;
      item.head.style.transform="rotate("+nod.toFixed(2)+"deg)";
      turn.style.transform="rotateY("+(3.2*sin(clock*.53)).toFixed(2)+"deg)";
      drawScarf(item);
    }
    token=requestAnimationFrame(animate);
  }
  function sync() {
    if (moving()) {
      if (!token) { last=performance.now()-32; token=requestAnimationFrame(animate); }
    } else {
      if (token) cancelAnimationFrame(token);
      token=0; rest();
    }
  }
  window.RouteMotion={
    show(phase, disabled) {pose.phase=phase; paused=!!disabled; sync();},
    energy(value) {energy=max(0,min(1,value));},
    pose(next) {Object.assign(pose,next); sync();},
    light(next) {light=next; paintLight();},
    settings(isOpen) {settings=isOpen; sync();}
  };
  document.addEventListener("visibilitychange",sync);
  media.addEventListener("change",sync);
  new IntersectionObserver(([entry])=>{visible=entry.isIntersecting; sync();})
    .observe(document.querySelector(".scene"));
  rest();
})();
