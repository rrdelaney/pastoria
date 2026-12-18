import type {RouteHandler} from '@pastoria/runtime/server';

const greet: RouteHandler = (request, {name}) => {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response(null, {status: 405, headers: {Allow: 'GET, HEAD'}});
  }
  return new Response(`Hello ${name}`);
};

export default greet;
