import test from 'node:test';
import assert from 'node:assert/strict';
import {advanceBenchmark,chooseEvaluationClip,addPrediction,evaluateRanking} from './highlightBenchmark.js';
const h=3600000,clip={id:'a',broadcaster_id:'42',view_count:10,duration:8};
test('no future outcome before horizon, same clip only, normalize observed views',()=>{
  let ledger=advanceBenchmark(null,[clip],'42',0);
  ledger=addPrediction(ledger,clip,75,0);
  const early=advanceBenchmark(ledger,[{...clip,view_count:20}],'42',h);
  assert.equal(early.pending.length,1);assert.equal(early.outcomes.length,0);
  const foreign=advanceBenchmark(ledger,[{...clip,broadcaster_id:'99',view_count:900}],'42',24*h);
  assert.equal(foreign.outcomes.length,0);
  const mature=advanceBenchmark(ledger,[{...clip,view_count:16}],'42',48*h);
  assert.equal(mature.pending.length,0);assert.equal(mature.outcomes[0].viewsPerDay,3);
  assert.equal(evaluateRanking(mature.outcomes).concordance,null);
});
test('rank concordance distinguishes correct, inverted and tied scores',()=>{
  assert.equal(evaluateRanking([{score:10,viewsPerDay:1},{score:90,viewsPerDay:5}]).concordance,1);
  assert.equal(evaluateRanking([{score:90,viewsPerDay:1},{score:10,viewsPerDay:5}]).concordance,0);
  assert.equal(evaluateRanking([{score:90,viewsPerDay:1},{score:90,viewsPerDay:5}]).concordance,.5);
  assert.equal(evaluateRanking([{score:90,viewsPerDay:0},{score:10,viewsPerDay:0}]).concordance,null);
  assert.equal(evaluateRanking([]).viralAccuracyVerified,false);
});
test('rotate unscored owned clips; reject view counter resets',()=>{
  const ledger=addPrediction(advanceBenchmark(null,[],'42',0),clip,50,0);
  assert.equal(chooseEvaluationClip([clip,{...clip,id:'b',broadcaster_id:'99'},{...clip,id:'c',duration:6}],'42',ledger).id,'c');
  assert.equal(advanceBenchmark(ledger,[{...clip,view_count:9}],'42',24*h).outcomes.length,0);
});
