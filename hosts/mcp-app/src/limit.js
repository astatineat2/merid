// FIFO semaphore shared by every tab, including automatic preview requests.
export function limitRequests(run,limit){
  const waiting=[]; let running=0;
  function pump(){
    while(running<limit&&waiting.length){
      const {args,resolve,reject}=waiting.shift(); running++;
      Promise.resolve().then(()=>run(...args)).then(resolve,reject).finally(()=>{running--;pump()});
    }
  }
  return (...args)=>new Promise((resolve,reject)=>{waiting.push({args,resolve,reject});pump()});
}
