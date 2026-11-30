import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

export function workspaceBuild(){
  const {version}=JSON.parse(readFileSync('package.json','utf8'));
  let build=process.env.GITHUB_SHA;
  if(!build)try{build=execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8',stdio:['ignore','pipe','ignore']}).trim();}catch{}
  return {release:version,build:/^[a-f0-9]{40}$/.test(build??'')?build:'development'};
}
