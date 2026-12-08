# Text toolbox

Three small, independent HTTP services. Each feature is its own application. Node.js standard library only; tests with `node --test`.

## Features

### slugify-{{RUN}}
`GET /slug?text=<text>` answers 200 with a JSON body `{"slug": "<slug>"}`. The slug is the text in lower case, with every run of characters other than `a`–`z` and `0`–`9` replaced by one dash, and no dash at either end. A missing or empty `text`, or text that leaves an empty slug, answers 400 with `{"error": "text is required"}`. Any other path answers 404.

### wordcount-{{RUN}}
`POST /count` takes a plain-text body and answers 200 with `{"words": <n>, "lines": <n>}`. Words are runs of non-whitespace characters. Lines are counted by newline characters, plus one when the text does not end in a newline; an empty body has 0 words and 0 lines. A body over 10000 bytes answers 413. Any method other than POST on `/count` answers 405. Any other path answers 404.

### celsius-{{RUN}}
`GET /fahrenheit?celsius=<number>` answers 200 with `{"fahrenheit": <number>}`, rounded to one decimal. `celsius` accepts negative and decimal numbers. A missing or non-numeric `celsius`, or one below -273.15, answers 400 with `{"error": "<reason>"}`. Any other path answers 404.
