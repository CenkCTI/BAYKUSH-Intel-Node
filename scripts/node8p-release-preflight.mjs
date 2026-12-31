import { access } from "node:fs/promises";
const confirmed=process.env.NODE8P_RELEASE_PREFLIGHT_CONFIRMED==="true";
if(!confirmed)throw new Error("Set NODE8P_RELEASE_PREFLIGHT_CONFIRMED=true to run the release preflight");
const image=process.env.BAYKUSH_NODE_IMAGE??"";
const required=[
 "deploy/production/compose.yml","deploy/production/scripts/deploy.sh",
 "deploy/production/scripts/preflight.sh","deploy/production/scripts/smoke-test.sh",
 "deploy/production/scripts/backup.sh","scripts/migrate.mjs",
];
const files=[];
for(const file of required){try{await access(file);files.push({file,present:true});}catch{files.push({file,present:false});}}
const digestPinned=/^[^\s@]+@sha256:[0-9a-f]{64}$/.test(image);
const missing=files.filter(item=>!item.present).map(item=>item.file);
if(missing.length>0||!digestPinned)process.exitCode=2;
console.log(JSON.stringify({
 schemaVersion:"NODE8P_RELEASE_PREFLIGHT_V1",
 imageDigestPinned:digestPinned,
 requiredFilesPresent:missing.length===0,
 missingFiles:missing,
 productionActionPerformed:false,
 mergePerformed:false,
},null,2));
