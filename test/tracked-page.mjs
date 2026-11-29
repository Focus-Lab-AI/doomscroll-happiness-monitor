export async function mockTrackedPage(page) {
  await page.setRequestInterception(true);
  page.on('request', (request) => {
    if (request.isNavigationRequest() && request.url() === 'https://www.youtube.com/') {
      return request.respond({
        contentType: 'text/html',
        body: '<!doctype html><title>Tracked fixture</title><main style="height:5000px"><button id="feed-anchor">Feed</button></main>',
      });
    }
    return request.continue();
  });
}
