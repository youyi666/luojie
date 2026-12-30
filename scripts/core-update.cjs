'use strict';
const {update}=require('../src/core-update.cjs');
const flags=process.argv.slice(2);
const scheduled=flags.includes('--scheduled');
update({scheduled, prompt:!scheduled && flags.includes('--prompt-stop'), checkOnly:flags.includes('--check')})
    .then(result=>{
        console.log(JSON.stringify(result));
        if (['failed','rolled-back','recovery-needed'].includes(result.state)) process.exitCode=1;
    })
    .catch(()=>{console.error('无法运行内核更新，请检查当前用户权限和安装目录。');process.exitCode=1;});
