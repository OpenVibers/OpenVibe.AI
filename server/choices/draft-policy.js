'use strict';

// The only workflows with the built-in Max effort and long answer allowance.
const isBlogDraft = (workflow) => workflow === 'blog.draft_post' || workflow === 'content.devblog';

module.exports = { isBlogDraft };
