import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {stripTypeScriptTypes} from 'node:module';
import {z} from 'zod';
import {AppIntegrationSourcePendingError} from '../src/lib/app-integration-source-projection.js';
import * as destination from '../src/lib/app-integration-destination.js';
const source=readFileSync(new URL('../src/routes/app-integration-destinations.ts',import.meta.url),'utf8');
const start=source.indexOf('export function appIntegrationDestinationFailure'),end=source.indexOf('/** Mounted',start);
const ReviewChanged=(destination as {AppIntegrationDestinationReviewChangedError?:new()=>Error}).AppIntegrationDestinationReviewChangedError;
const failure=new Function('z','AppIntegrationSourcePendingError','AppIntegrationDestinationReviewChangedError',stripTypeScriptTypes(source.slice(start,end).replace('export function','function'),{mode:'transform'})+';return appIntegrationDestinationFailure;')(z,AppIntegrationSourcePendingError,ReviewChanged??class MissingReviewChangedError extends Error{});
test('destination HTTP distinguishes authorized publication lag and review changes while preserving ordinary denials',()=>{
 assert.equal(failure(new AppIntegrationSourcePendingError()).status,409);assert.equal(failure(new AppIntegrationSourcePendingError()).body.code,'APP_INTEGRATION_SOURCE_PENDING');
 assert.equal(typeof ReviewChanged,'function','destination service must export AppIntegrationDestinationReviewChangedError');
 const changed=failure(new ReviewChanged!());
 assert.equal(changed.status,409);assert.equal(changed.body.code,'APP_INTEGRATION_DESTINATION_REVIEW_CHANGED');
 for(const error of [Error('revoked'),Error('foreign account'),Error('APP_INTEGRATION_SOURCE_PENDING'),{code:'APP_INTEGRATION_SOURCE_PENDING'},Error('APP_INTEGRATION_DESTINATION_REVIEW_CHANGED'),{code:'APP_INTEGRATION_DESTINATION_REVIEW_CHANGED'}]){assert.equal(failure(error).status,403);assert.equal(failure(error).body.code,'APP_INTEGRATION_DESTINATION_CHANGED_OR_DENIED');}
 const result=z.object({id:z.uuid()}).safeParse({id:'invalid'});assert.equal(failure(result.error).status,400);
});
