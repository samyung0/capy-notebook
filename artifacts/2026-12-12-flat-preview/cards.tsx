import '../../src/styles/tailwind.css';
import {useState,useEffect} from 'react';
import {createRoot} from 'react-dom/client';
import {CollectionCardFace} from '../../src/components/app/CollectionCardFace';
import {fitWorkspaceIcon} from '../../src/api/covers';
import {IMAGE_ACCEPT} from '../../src/lib/fitImage';
import cells from '../../src/mocks/fixtures/covers/cells.jpg?url';
import hills from '../../src/mocks/fixtures/covers/hills.jpg?url';

const banner={asset:'sample',style:'image' as const,color:'#692845',imageUrl:cells,x:0.5,y:0.5};
function Gallery(){
  const [preview,setPreview]=useState<string>();
  const [error,setError]=useState('');
  useEffect(()=>()=>{if(preview)URL.revokeObjectURL(preview)},[preview]);
  const icon=preview || hills;
  return <main className="demo"><div className="sheet">
    <header><div><h1>Workspace artwork</h1><p>Compare the default card and a photo banner.</p></div>
    <label>Try an icon<input type="file" accept={IMAGE_ACCEPT} onChange={async e=>{
      const file=e.target.files?.[0];
      if (!file)return;
      setError('');
      try{setPreview(URL.createObjectURL(await fitWorkspaceIcon(file)))}
      catch{setError('Choose another image.')}
    }}/></label></header>
    {error && <p role="alert">{error}</p>}
    <div className="samples">
      {['No icon','Top corner','Beside the title'].map((label,i)=><section key={label}>
        <h2>{label}</h2>
        {[undefined,banner].map(cover=><div className={i===2?'sample title':'sample'} key={cover?.asset??'plain'}>
          <CollectionCardFace kind="workspace" id="ws_bio" name="Biology 101" line="Workspace · 3 topics" cover={cover}
            header={<>{i===1 && <img className="badge small" alt="" src={icon}/>}Shared<span style={{opacity:0.8,fontWeight:400}}>#Cells #Genetics</span></>} />
          {i===2 && <img className="badge" alt="" src={icon}/>}
        </div>)}
      </section>)}
    </div>
    <div className="contexts">
      <section><h2>Dashboard</h2><div className="context"><img alt="" style={{width:48,height:48,borderRadius:12}} src={icon}/><div><strong style={{fontSize:24}}>Biology 101</strong><p>3 topics · 12 files · 8 members</p></div></div></section>
      <section><h2>Workspace picker</h2><div className="context picker"><div><img alt="" src={icon}/>Biology 101</div><div><img alt="" src="/icons/waves-02.svg"/>English Literature</div></div></section>
    </div>
  </div></main>
}
createRoot(document.getElementById('demo')!).render(<Gallery/>);
