// Several Gamepad API slots merged into one controller sample. Steam (on the Deck and elsewhere) can expose
// the same hardware as more than one virtual pad, and a slot can keep reporting stale input.
// Gamepad objects can change in place. Remember numeric samples, never
// references to their live arrays. Steam can leave a virtual slot reporting
// a held button while new input is arriving on a different slot.
export type Sample=Pick<Gamepad,"axes"|"buttons">;
type Snapshot={id:string;bits:number;axes:number[]};
const pressed=(b:GamepadButton,i:number)=>b.pressed||((i===6||i===7)&&b.value>=.3);

export class DeckPads {
  private previous=new Map<number,Snapshot>();
  private sticks=[-1,-1];
  private buttons=-1;
  private port=-1;

  disconnect(index:number){
    this.previous.delete(index);
    if(this.buttons===index)this.buttons=-1;
    for(let i=0;i<2;i++)if(this.sticks[i]===index)this.sticks[i]=-1;
    if(this.port!==index)return false;
    this.port=-1;
    return true;
  }

  poll(pads:readonly (Gamepad|null)[]){
    let down=0,activity=false;
    const before=this.sticks[0];
    const live=pads.filter((p):p is Gamepad=>!!p&&p.connected!==false);
    for(const index of this.previous.keys()){
      if(!live.some(p=>p.index===index))this.disconnect(index);
    }
    for(const p of live){
      const {index,id}=p;
      const last=this.previous.get(index);
      const old=last?.id===id?last:undefined;
      const bits=p.buttons.slice(0,17).reduce((n,b,i)=>pressed(b,i)?n|(1<<i):n,0);
      const edges=bits&~(old?.bits??0);
      const axes=Array.from({length:4},(_,i)=>p.axes[i]||0);
      // A fresh movement wins over a stale slot. A press on another
      // slot mustn't interrupt either stick, even during a reload.
      for(let stick=0;stick<2;stick++){
        const i=stick*2,x=axes[i],y=axes[i+1],u=old?.axes[i]??0,v=old?.axes[i+1]??0;
        const threshold=stick ? .24 : .18;
        if(Math.hypot(x,y)>threshold&&(Math.hypot(u,v)<=threshold||Math.hypot(x-u,y-v)>.09)){
          this.sticks[stick]=index;
          this.port=index;activity=true;
        }
      }
      if(edges){
        down|=edges;
        this.buttons=this.port=index;activity=true;
      }
      this.previous.set(index,{id,bits,axes});
    }
    const axes=this.sticks.flatMap((index,i)=>this.previous.get(index)?.axes.slice(i*2,i*2+2)??[0,0]);
    const source=live.find(p=>p.index===this.buttons);
    const buttons=source?.buttons.slice(0,17).map((b,i)=>
      !b.pressed&&pressed(b,i)?{pressed:true,value:b.value,touched:true}:b)??[];
    const sample=live.length?{axes,buttons}:null;
    return {sample,down,activity,changedStick:this.sticks[0]!==before};
  }
}
