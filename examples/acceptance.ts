import assert from "node:assert/strict";
import {mkdtemp,writeFile,readFile,rm} from "node:fs/promises";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {main} from "../src/main.js";
import {synthetic, directories, titles, step} from "./synthetic.js";
import { unpack } from "../src/package/archive.js";
import { intake } from "../src/package/intake.js";
import { Directory } from "../src/directory/index.js";
import { exportRoute } from "../src/field/edition.js";

const materials=synthetic();
const dir=await mkdtemp(join(tmpdir(),"wayfinding-practice-"));
try {
  const names=[];
  for (const item of materials) {
    const path=join(dir,item.id);
    await writeFile(path,item.bytes);
    names.push({id:item.id,path});
  }
  const files=join(dir,"manifest.json"), output=join(dir,"terminal.json");
  await writeFile(files,JSON.stringify(names));
  const before=await main(["name",files,"A","GUEST","79"]);
  const after=await main(["name",files,"A","GUEST","80"]);
  assert.ok(before && "title" in before && before.title==="Old Hall");
  assert.ok(after && "title" in after && after.title==="Elm Hall");
  const full=await main(["route",files,"A","C","42","120","GUEST","step-free"]);
  assert.ok(full && "arrive" in full && full.arrive===55);
  const ship=await main(["export",files,"A","C","42","120","GUEST","step-free","3000",output]);
  assert.ok(ship && "delivered" in ship && ship.delivered);
  const portable=await main(["import",output]);
  assert.ok(portable && "ok" in portable && portable.ok);

  const original=new Directory(intake(synthetic()).items);
  const trial=await exportRoute(original,step,3000,async at=>{
    const file=synthetic().find(row=>row.id===at.bundle)!;
    return file.bytes.subarray(at.start,at.end);
  });
  assert.ok(trial.delivered);
  const edition=trial.delivery;

  const renamedPath=join(dir,"RENAMED");
  await writeFile(renamedPath,directories({names:titles.map(row=>row.id==="A-OLD"?{...row,title:"River Hall"}:row)}));
  const renamedManifest=join(dir,"renamed-manifest.json");
  await writeFile(renamedManifest,JSON.stringify([{id:"DIRECTORY",path:renamedPath},{id:"ROUTES",path:names[1]!.path}]));

  const clipped=synthetic()[1]!.bytes;
  const cut=unpack(clipped).sections[1]!.position.start;
  const clippedPath=join(dir,"CLIPPED");
  await writeFile(clippedPath,clipped.subarray(0,cut));
  const clippedManifest=join(dir,"clipped-manifest.json");
  await writeFile(clippedManifest,JSON.stringify([{id:"DIRECTORY",path:names[0]!.path},{id:"ROUTES",path:clippedPath}]));
  const bareManifest=join(dir,"bare-manifest.json");
  await writeFile(bareManifest,JSON.stringify([{id:"DIRECTORY",path:names[0]!.path}]));

  const keepRequests=join(dir,"keep-requests.json");
  const swapRequests=join(dir,"swap-requests.json");
  const clipRequests=join(dir,"clip-requests.json");
  const goneRequests=join(dir,"gone-requests.json");
  await writeFile(keepRequests,JSON.stringify([{device:"KEEP",held:["DIRECTORY","ROUTES"],edition}]));
  await writeFile(swapRequests,JSON.stringify([{device:"SWAP",held:["DIRECTORY","ROUTES"],edition}]));
  await writeFile(clipRequests,JSON.stringify([{device:"CLIP",held:["DIRECTORY","ROUTES"],edition}]));
  await writeFile(goneRequests,JSON.stringify([{device:"GONE",held:["DIRECTORY"],edition}]));

  const keepCatalog=join(dir,"keep-recovery.json");
  const swapCatalog=join(dir,"swap-recovery.json");
  const clipCatalog=join(dir,"clip-recovery.json");
  const goneCatalog=join(dir,"gone-recovery.json");
  const keepSummary=await main(["recover",files,keepRequests,"1048576",keepCatalog]) as {conclusions:{device:string;status:string;delivery:number|null}[]};
  const swapSummary=await main(["recover",renamedManifest,swapRequests,"1048576",swapCatalog]) as {conclusions:{device:string;status:string;delivery:number|null}[]};
  const clipSummary=await main(["recover",clippedManifest,clipRequests,"1048576",clipCatalog]) as {conclusions:{device:string;status:string;delivery:number|null}[]};
  const goneSummary=await main(["recover",bareManifest,goneRequests,"1048576",goneCatalog]) as {conclusions:{device:string;status:string;delivery:number|null}[]};

  const keep=keepSummary.conclusions[0]!;
  const swap=swapSummary.conclusions[0]!;
  const clip=clipSummary.conclusions[0]!;
  const gone=goneSummary.conclusions[0]!;
  assert.equal(keep.status,"restorable");
  assert.ok(keep.delivery!==null);
  assert.equal(swap.status,"rerouted");
  assert.ok(swap.delivery!==null);
  assert.equal(clip.status,"blocked");
  assert.equal(clip.delivery,null);
  assert.equal(gone.status,"blocked");
  assert.equal(gone.delivery,null);

  const swapDoc=JSON.parse(await readFile(swapCatalog,"utf8")) as {conclusions:{delivery:{edition:unknown}|null}[]};
  const swapEdition=swapDoc.conclusions[0]!.delivery!.edition;
  const written=join(dir,"swap-edition.json");
  await writeFile(written,JSON.stringify(swapEdition));
  const verified=await main(["import",written]);
  assert.ok(verified && "ok" in verified && verified.ok);

  const later2=materials[1].bytes.subarray(0,-2);
  await writeFile(names[1]!.path,later2);
  const inspected=await main(["inventory",files]);
  assert.ok(inspected && "files" in inspected && inspected.files[1].issues[0].section===11);
  const later=await main(["route",files,"A","C","42","120","GUEST","step-free"]);
  assert.ok(later && "arrive" in later && later.arrive===55);
  const audit=await main(["audit",files,output]);
  assert.ok(audit && "ok" in audit && !audit.ok);
  console.log(JSON.stringify({old:before.title,renamed:after.title,arrival:full.arrive,
    portable:portable.ok,lossAt:inspected.files[1].issues[0].section,arrivalAfterLoss:later.arrive,originsStillVerifiable:audit.ok,
    recovery:{restorable:keep.status,rerouted:swap.status,
      sectionWithdrawal:clip.status,wholeSourceWithdrawal:gone.status,sameVerdict:clip.status===gone.status}}));
} finally {
  await rm(dir,{recursive:true,force:true});
}
