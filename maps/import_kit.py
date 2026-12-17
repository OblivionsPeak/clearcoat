from pathlib import Path
import json, numpy as np
import sys
root=Path(sys.argv[1])
out=Path(sys.argv[2])
out.mkdir(parents=True, exist_ok=True)
for path in sorted(root.glob('*/car.json')):
    car=json.loads(path.read_text(encoding='utf-8'))
    a=np.load(path.with_name('islands.npz'))['islands']
    assert a.shape==(2048,2048)
    regions=[]
    names={}
    for name,ids in car['zones'].items():
        if isinstance(ids,int): ids=[ids]
        for k,i in enumerate(ids):
            names[i]=name.replace('_',' ').title()+(' '+str(k+1) if len(ids)>1 else '')
    pairs={}
    for rule in car['mirrors'].values():
        for i,j in rule['pairs']:
            pairs[i]=(j,rule['axis_sum'])
            pairs[j]=(i,rule['axis_sum'])
    print(car['name'],a.shape,len(names),len(pairs))
    for i in sorted(set(names)|set(pairs)):
        y,x=np.where(a==i)
        l,t,r,b=map(int,[x.min(),y.min(),x.max()+1,y.max()+1])
        name=names.get(i,'Panel '+str(i))
        def add(key,name,x,y,w,h,other=None):
            assert 0<=x<x+w<=2048 and 0<=y<y+h<=2048
            region=dict(id='kit_'+str(key),name=name,x=x,y=y,w=w,h=h)
            if other is not None:
                region.update(mirror='kit_'+str(other),mirrorKind='flipV')
            regions.append(region)
        if i not in pairs:
            add(i,name,l,t,r-l,b-t)
            continue
        j,axis=pairs[i]
        # Expand both bounds symmetrically to preserve y' = axis - y.
        yy,xx=np.where(a==j)
        l=min(l,int(xx.min()))
        r=max(r,int(xx.max())+1)
        t=min(t,axis-int(yy.max())-1)
        b=max(b,axis-int(yy.min()))
        if i==j:
            mid=axis/2
            add(f'{i}_a',name+' · upper',l,t,r-l,mid-t,f'{i}_b')
            add(f'{i}_b',name+' · lower',l,mid,r-l,b-mid,f'{i}_a')
        else:
            add(i,name,l,t,r-l,b-t,j)
    regions.sort(key=lambda r:-r['w']*r['h'])
    data=dict(format='clearcoat-measurements/1',size=2048,car=car['name'],regions=regions,views=[])
    file=out/(path.parent.name+'.measurements.json')
    file.write_text(json.dumps(data,indent=2,ensure_ascii=False)+'\n',encoding='utf-8')
