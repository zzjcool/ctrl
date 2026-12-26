#import <Foundation/Foundation.h>
#import <objc/runtime.h>
#import <objc/message.h>

extern void *dlopen(const char *path, int mode);
#import <stdio.h>
#import <string.h>

@class NSURLSessionTask;
@class NSURLSessionDataTask;
@class NSURLSessionConfiguration;
@class NSMutableURLRequest;

@interface NSURLRequest : NSObject
- (instancetype)initWithURL:(NSURL *)URL;
@property(copy) NSString *HTTPMethod;
@property(copy) NSData *HTTPBody;
@property NSTimeInterval timeoutInterval;
- (void)setValue:(NSString *)value forHTTPHeaderField:(NSString *)field;
- (NSString *)valueForHTTPHeaderField:(NSString *)field;
@end

@interface NSMutableURLRequest : NSURLRequest
@end

@interface NSURLResponse : NSObject
@end

@interface NSHTTPURLResponse : NSURLResponse
@property(readonly) NSInteger statusCode;
@property(readonly, copy) NSDictionary *allHeaderFields;
@end

@interface NSURLSessionConfiguration : NSObject
+ (instancetype)defaultSessionConfiguration;
+ (instancetype)ephemeralSessionConfiguration;
@property NSTimeInterval timeoutIntervalForRequest;
@property NSTimeInterval timeoutIntervalForResource;
@end

@interface NSURLSessionTask : NSObject
- (void)resume;
- (void)cancel;
@end

@interface NSURLSessionDataTask : NSURLSessionTask
@end

@interface NSURLSession : NSObject
+ (instancetype)sharedSession;
+ (instancetype)sessionWithConfiguration:(NSURLSessionConfiguration *)configuration delegate:(id)delegate delegateQueue:(id)queue;
- (NSURLSessionDataTask *)dataTaskWithRequest:(NSURLRequest *)request;
- (NSURLSessionDataTask *)dataTaskWithRequest:(NSURLRequest *)request completionHandler:(void (^)(NSData *data, NSURLResponse *response, NSError *error))completionHandler;
- (void)invalidateAndCancel;
@end

@interface NSJSONSerialization : NSObject
+ (id)JSONObjectWithData:(NSData *)data options:(NSUInteger)opt error:(NSError **)error;
@end

@interface NSString (Phase0FormatInit)
- (instancetype)initWithFormat:(NSString *)format arguments:(va_list)argList;
@end

static NSMutableString *gOut;
static int gAVLoaded = 0;
static double gStart = 0;

static NSString *trimStr(NSString *s) {
  return [s stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceCharacterSet]];
}

static void out(NSString *fmt, ...) {
  va_list args;
  va_start(args, fmt);
  NSString *raw = [[NSString alloc] initWithFormat:fmt arguments:args];
  va_end(args);
  double elapsed = ([NSDate timeIntervalSinceReferenceDate] - gStart) * 1000.0;
  NSString *line = [[NSString alloc] initWithFormat:@"+%ldms %@", (long)elapsed, raw];
  if (!gOut) gOut = [[NSMutableString alloc] init];
  [gOut appendString:line];
  [gOut appendString:@"\n"];
  NSLog(@"POC %@", line);
}

static NSString *bodyString(NSData *data) {
  if (!data) return @"";
  NSString *s = [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding];
  return s ?: @"";
}

static id parseJSON(NSData *data) {
  if (!data || [data length] == 0) return nil;
  NSError *err = nil;
  id obj = [NSJSONSerialization JSONObjectWithData:data options:0 error:&err];
  return obj;
}

static NSString *headerValue(NSDictionary *headers, NSString *name) {
  NSString *want = [name lowercaseString];
  for (NSString *key in headers) {
    if ([[key lowercaseString] isEqualToString:want]) {
      id value = [headers objectForKey:key];
      return [value isKindOfClass:[NSString class]] ? value : @"";
    }
  }
  return @"";
}

static NSDictionary *sendRequest(NSString *method, NSString *urlStr, NSDictionary *headers, NSData *body) {
  NSURL *url = [NSURL URLWithString:urlStr];
  if (!url) return @{@"status": @(-1), @"body": [NSData data], @"headers": @{}, @"error": @"bad url"};
  NSMutableURLRequest *req = [[NSMutableURLRequest alloc] initWithURL:url];
  [req setHTTPMethod:method];
  [req setTimeoutInterval:20.0];
  if (headers) {
    for (NSString *key in headers) {
      NSString *value = [headers objectForKey:key];
      if ([value isKindOfClass:[NSString class]]) {
        [req setValue:value forHTTPHeaderField:key];
      }
    }
  }
  if (body) [req setHTTPBody:body];
  dispatch_semaphore_t sem = dispatch_semaphore_create(0);
  __block NSInteger status = -1;
  __block NSData *respData = nil;
  __block NSDictionary *respHeaders = nil;
  __block NSString *errStr = @"";
  NSURLSessionDataTask *task = [[NSURLSession sharedSession] dataTaskWithRequest:req completionHandler:^(NSData *data, NSURLResponse *response, NSError *error) {
    if (error) errStr = [error localizedDescription] ?: @"error";
    respData = data;
    if ([response isKindOfClass:NSClassFromString(@"NSHTTPURLResponse")]) {
      NSHTTPURLResponse *http = (NSHTTPURLResponse *)response;
      status = [http statusCode];
      respHeaders = [http allHeaderFields];
    }
    dispatch_semaphore_signal(sem);
  }];
  [task resume];
  long waited = dispatch_semaphore_wait(sem, dispatch_time(DISPATCH_TIME_NOW, (int64_t)(25ull * NSEC_PER_SEC)));
  if (waited != 0) {
    [task cancel];
    errStr = @"timeout";
  }
  return @{@"status": @(status), @"body": respData ?: [NSData data], @"headers": respHeaders ?: @{}, @"error": errStr};
}

static NSString *realToken(void) {
  id value = [[NSBundle mainBundle] objectForInfoDictionaryKey:@"CtrlRealToken"];
  return [value isKindOfClass:[NSString class]] ? value : @"";
}

static NSString *mockToken(void) {
  id value = [[NSBundle mainBundle] objectForInfoDictionaryKey:@"CtrlMockToken"];
  return [value isKindOfClass:[NSString class]] ? value : @"";
}

static NSDictionary *authHeaders(NSString *token) {
  return @{@"Authorization": [@"Bearer " stringByAppendingString:token]};
}

static NSString *realBase(void) {
  id value = [[NSBundle mainBundle] objectForInfoDictionaryKey:@"CtrlRealBase"];
  return [value isKindOfClass:[NSString class]] && [value length] > 0 ? value : @"http://127.0.0.1:7333";
}

static NSString *mockBase(void) {
  id value = [[NSBundle mainBundle] objectForInfoDictionaryKey:@"CtrlMockBase"];
  return [value isKindOfClass:[NSString class]] && [value length] > 0 ? value : @"http://127.0.0.1:7444";
}

static NSString *originHost(void) {
  return realBase();
}

static void probeReal(void) {
  NSString *token = realToken();
  out(@"REAL_TOKEN_PRESENT %s", [token length] > 0 ? "yes" : "no");
  NSDictionary *r = sendRequest(@"GET", [realBase() stringByAppendingString:@"/api/v1/time"], nil, nil);
  id j = parseJSON([r objectForKey:@"body"]);
  out(@"REAL_TIME status=%ld json=%s err=%@", (long)[[r objectForKey:@"status"] integerValue], (j != nil) ? "yes" : "no", [r objectForKey:@"error"]);

  r = sendRequest(@"GET", [realBase() stringByAppendingString:@"/api/v1/auth/status"], nil, nil);
  j = parseJSON([r objectForKey:@"body"]);
  out(@"REAL_AUTH_ANON status=%ld authenticated=%s", (long)[[r objectForKey:@"status"] integerValue], [[j objectForKey:@"authenticated"] boolValue] ? "true" : "false");

  r = sendRequest(@"GET", [realBase() stringByAppendingString:@"/api/v1/auth/status"], authHeaders(token), nil);
  j = parseJSON([r objectForKey:@"body"]);
  out(@"REAL_AUTH_BEARER status=%ld authenticated=%s", (long)[[r objectForKey:@"status"] integerValue], [[j objectForKey:@"authenticated"] boolValue] ? "true" : "false");

  r = sendRequest(@"GET", [realBase() stringByAppendingString:@"/api/v1/time"], @{@"Origin": originHost()}, nil);
  out(@"REAL_ORIGIN_OK status=%ld", (long)[[r objectForKey:@"status"] integerValue]);
  r = sendRequest(@"GET", [realBase() stringByAppendingString:@"/api/v1/time"], @{@"Origin": @"http://evil.example"}, nil);
  out(@"REAL_ORIGIN_MISMATCH status=%ld", (long)[[r objectForKey:@"status"] integerValue]);

  r = sendRequest(@"GET", [realBase() stringByAppendingString:@"/api/v1/focus?view=panel&finished=0"], authHeaders(token), nil);
  j = parseJSON([r objectForKey:@"body"]);
  NSArray *items = [j objectForKey:@"items"];
  out(@"REAL_FOCUS status=%ld items=%lu", (long)[[r objectForKey:@"status"] integerValue], (unsigned long)[items count]);

  r = sendRequest(@"GET", [realBase() stringByAppendingString:@"/api/v1/settings"], authHeaders(token), nil);
  j = parseJSON([r objectForKey:@"body"]);
  out(@"REAL_SETTINGS status=%ld items=%lu", (long)[[r objectForKey:@"status"] integerValue], (unsigned long)[[j objectForKey:@"settings"] count]);

  r = sendRequest(@"GET", [realBase() stringByAppendingString:@"/api/v1/agent/events?tail=5"], authHeaders(token), nil);
  j = parseJSON([r objectForKey:@"body"]);
  out(@"REAL_AGENT_EVENTS status=%ld events=%lu total=%@", (long)[[r objectForKey:@"status"] integerValue], (unsigned long)[[j objectForKey:@"events"] count], [j objectForKey:@"total"]);
}

@interface Phase0SSEDelegate : NSObject
@property(nonatomic, strong) NSMutableData *buffer;
@property(nonatomic, copy) NSString *eventName;
@property(nonatomic, strong) NSMutableArray *dataLines;
@property(nonatomic, strong) NSMutableArray *eventNames;
@property(nonatomic, strong) NSString *lastEventId;
@property(nonatomic, strong) NSString *errorText;
@property(nonatomic, strong) NSString *contentType;
@property(nonatomic, assign) NSInteger status;
@property(nonatomic, assign) BOOL finished;
@property(nonatomic, assign) BOOL sawHello;
@property(nonatomic, assign) BOOL sawSnapshot;
@property(nonatomic, assign) BOOL sawReconnect;
@property(nonatomic, assign) BOOL sawFirstDelta;
@property(nonatomic, assign) NSInteger topicCount;
@property(nonatomic, copy) NSString *recoveredFrom;
@property(nonatomic, assign) BOOL stopOnSnapshot;
@property(nonatomic, assign) BOOL stopOnReconnect;
@property(nonatomic, strong) NSURLSessionDataTask *task;
@property(nonatomic, strong) NSURLSession *session;
@property(nonatomic, assign) dispatch_semaphore_t doneSem;
@property(nonatomic, copy) NSString *label;
@end

@implementation Phase0SSEDelegate

- (instancetype)init {
  self = [super init];
  if (self) {
    _buffer = [[NSMutableData alloc] init];
    _dataLines = [[NSMutableArray alloc] init];
    _eventNames = [[NSMutableArray alloc] init];
    _lastEventId = @"";
    _errorText = @"";
    _contentType = @"";
    _recoveredFrom = @"";
  }
  return self;
}

- (void)URLSession:(NSURLSession *)session dataTask:(NSURLSessionDataTask *)dataTask didReceiveResponse:(NSURLResponse *)response completionHandler:(void (^)(NSInteger))completionHandler {
  if ([response isKindOfClass:NSClassFromString(@"NSHTTPURLResponse")]) {
    NSHTTPURLResponse *http = (NSHTTPURLResponse *)response;
    self.status = [http statusCode];
    self.contentType = headerValue([http allHeaderFields], @"content-type");
  }
  completionHandler(1);
}

- (void)URLSession:(NSURLSession *)session dataTask:(NSURLSessionDataTask *)dataTask didReceiveData:(NSData *)data {
  [self.buffer appendData:data];
  [self drain];
}

- (void)URLSession:(NSURLSession *)session task:(NSURLSessionTask *)task didCompleteWithError:(NSError *)error {
  if (error) self.errorText = [error localizedDescription] ?: @"error";
  [self drain];
  self.finished = YES;
  if (self.doneSem) dispatch_semaphore_signal(self.doneSem);
}

- (void)stopTask {
  if (self.task) [self.task cancel];
}

- (void)drain {
  while (YES) {
    const uint8_t *bytes = (const uint8_t *)[self.buffer bytes];
    NSUInteger len = [self.buffer length];
    NSUInteger pos = NSNotFound;
    for (NSUInteger i = 0; i < len; i++) {
      if (bytes[i] == '\n') { pos = i; break; }
    }
    if (pos == NSNotFound) break;
    NSData *lineData = [self.buffer subdataWithRange:NSMakeRange(0, pos)];
    [self.buffer replaceBytesInRange:NSMakeRange(0, pos + 1) withBytes:"" length:0];
    NSString *line = bodyString(lineData);
    if ([line hasSuffix:@"\r"]) line = [line substringToIndex:[line length] - 1];
    [self handleLine:line];
  }
}

- (void)handleLine:(NSString *)line {
  if ([line length] == 0) {
    if ([self.dataLines count] > 0 || [self.eventName length] > 0) {
      NSString *name = [self.eventName length] > 0 ? self.eventName : @"message";
      NSString *payload = [self.dataLines componentsJoinedByString:@"\n"];
      [self.eventNames addObject:name];
      if ([name isEqualToString:@"hello"]) {
        self.sawHello = YES;
        id j = parseJSON([payload dataUsingEncoding:NSUTF8StringEncoding]);
        id topics = [j objectForKey:@"topics"];
        if ([topics isKindOfClass:[NSArray class]]) self.topicCount = [topics count];
      } else if ([name isEqualToString:@"snapshot"]) {
        self.sawSnapshot = YES;
        if (self.stopOnSnapshot) [self stopTask];
      } else if ([name isEqualToString:@"turn.state"]) {
        id j = parseJSON([payload dataUsingEncoding:NSUTF8StringEncoding]);
        if ([[j objectForKey:@"reconnected"] boolValue]) {
          self.sawReconnect = YES;
          id from = [j objectForKey:@"recoveredFrom"];
          if ([from isKindOfClass:[NSString class]]) self.recoveredFrom = from;
        }
        if (self.stopOnReconnect && self.sawReconnect) [self stopTask];
      } else if ([name isEqualToString:@"turn.delta"]) {
        if (!self.sawFirstDelta) self.sawFirstDelta = YES;
      }
      self.eventName = @"";
      [self.dataLines removeAllObjects];
    }
    return;
  }
  if ([line hasPrefix:@":"]) return;
  if ([line hasPrefix:@"event:"]) {
    self.eventName = trimStr([line substringFromIndex:6]);
    return;
  }
  if ([line hasPrefix:@"data:"]) {
    [self.dataLines addObject:trimStr([line substringFromIndex:5])];
    return;
  }
  if ([line hasPrefix:@"id:"]) {
    NSString *value = trimStr([line substringFromIndex:3]);
    if ([value length] > 0) self.lastEventId = value;
    return;
  }
  if ([line hasPrefix:@"retry:"]) return;
}

@end

static Phase0SSEDelegate *openSSE(NSString *urlStr, NSDictionary *headers, BOOL stopOnSnapshot, BOOL stopOnReconnect, NSString *label) {
  NSURL *url = [NSURL URLWithString:urlStr];
  NSMutableURLRequest *req = [[NSMutableURLRequest alloc] initWithURL:url];
  [req setHTTPMethod:@"GET"];
  [req setTimeoutInterval:60.0];
  [req setValue:@"text/event-stream" forHTTPHeaderField:@"Accept"];
  [req setValue:@"no-cache" forHTTPHeaderField:@"Cache-Control"];
  if (headers) {
    for (NSString *key in headers) [req setValue:[headers objectForKey:key] forHTTPHeaderField:key];
  }
  Phase0SSEDelegate *delegate = [[Phase0SSEDelegate alloc] init];
  delegate.stopOnSnapshot = stopOnSnapshot;
  delegate.stopOnReconnect = stopOnReconnect;
  delegate.label = label;
  delegate.doneSem = dispatch_semaphore_create(0);
  NSURLSessionConfiguration *cfg = [NSURLSessionConfiguration ephemeralSessionConfiguration];
  cfg.timeoutIntervalForRequest = 45.0;
  cfg.timeoutIntervalForResource = 60.0;
  NSURLSession *session = [NSURLSession sessionWithConfiguration:cfg delegate:delegate delegateQueue:nil];
  NSURLSessionDataTask *task = [session dataTaskWithRequest:req];
  delegate.task = task;
  delegate.session = session;
  [task resume];
  return delegate;
}

static void waitSSE(Phase0SSEDelegate *delegate, NSTimeInterval timeout, NSURLSession **keepSession) {
  long waited = dispatch_semaphore_wait(delegate.doneSem, dispatch_time(DISPATCH_TIME_NOW, (int64_t)(timeout * NSEC_PER_SEC)));
  if (waited != 0) {
    [delegate stopTask];
    dispatch_semaphore_wait(delegate.doneSem, dispatch_time(DISPATCH_TIME_NOW, (int64_t)(1.5 * NSEC_PER_SEC)));
  }
  if (delegate.session) [delegate.session invalidateAndCancel];
}

static void probeMockSSE(void) {
  NSString *token = mockToken();
  NSData *loginBody = [@"{\"token\":\"phase0-mock-token\"}" dataUsingEncoding:NSUTF8StringEncoding];
  NSDictionary *r = sendRequest(@"POST", [mockBase() stringByAppendingString:@"/api/v1/auth/login"], @{@"Content-Type": @"application/json"}, loginBody);
  NSString *setCookie = headerValue([r objectForKey:@"headers"], @"set-cookie");
  NSString *cookie = @"";
  if ([setCookie length] > 0) {
    NSArray *parts = [setCookie componentsSeparatedByString:@";"];
    if ([parts count] > 0) cookie = [parts objectAtIndex:0];
  }
  id j = parseJSON([r objectForKey:@"body"]);
  out(@"MOCK_LOGIN status=%ld ok=%s cookie=%s", (long)[[r objectForKey:@"status"] integerValue], [[j objectForKey:@"ok"] boolValue] ? "true" : "false", [cookie length] > 0 ? "yes" : "no");

  r = sendRequest(@"GET", [mockBase() stringByAppendingString:@"/api/v1/auth/status"], cookie.length > 0 ? @{@"Cookie": cookie} : nil, nil);
  j = parseJSON([r objectForKey:@"body"]);
  out(@"MOCK_AUTH_COOKIE status=%ld authenticated=%s", (long)[[r objectForKey:@"status"] integerValue], [[j objectForKey:@"authenticated"] boolValue] ? "true" : "false");

  NSDictionary *h = authHeaders(token);
  Phase0SSEDelegate *first = openSSE([mockBase() stringByAppendingString:@"/api/v1/stream?mode=reconnect"], h, NO, NO, @"conn1");
  waitSSE(first, 4.0, NULL);
  out(@"MOCK_SSE_CONN1 status=%ld ct=%@ hello=%@ snapshot=%@ id=%@ events=%@ sawdelta=%@ err=%@", (long)first.status, first.contentType, first.sawHello ? @"true" : @"false", first.sawSnapshot ? @"true" : @"false", first.lastEventId, [first.eventNames componentsJoinedByString:@","], first.sawFirstDelta ? @"true" : @"false", first.errorText);

  NSMutableDictionary *h2 = [NSMutableDictionary dictionaryWithDictionary:h];
  NSString *lastId = [first.lastEventId length] > 0 ? first.lastEventId : @"7";
  [h2 setObject:lastId forKey:@"Last-Event-ID"];
  Phase0SSEDelegate *second = openSSE([mockBase() stringByAppendingString:@"/api/v1/stream?mode=reconnect"], h2, NO, YES, @"conn2");
  waitSSE(second, 4.0, NULL);
  out(@"MOCK_SSE_CONN2 status=%ld ct=%@ hello=%@ reconnected=%@ recoveredFrom=%@ id=%@ events=%@ err=%@", (long)second.status, second.contentType, second.sawHello ? @"true" : @"false", second.sawReconnect ? @"true" : @"false", second.recoveredFrom, second.lastEventId, [second.eventNames componentsJoinedByString:@","], second.errorText);
}

static void probeRealSSE(void) {
  NSString *token = realToken();
  Phase0SSEDelegate *sse = openSSE([realBase() stringByAppendingString:@"/api/v1/stream"], authHeaders(token), YES, NO, @"real");
  waitSSE(sse, 5.0, NULL);
  out(@"REAL_SSE status=%ld ct=%@ hello=%@ snapshot=%@ topics=%ld events=%@ err=%@", (long)sse.status, sse.contentType, sse.sawHello ? @"true" : @"false", sse.sawSnapshot ? @"true" : @"false", (long)sse.topicCount, [sse.eventNames componentsJoinedByString:@","], sse.errorText);
}

static NSDictionary *uploadFixture(NSString *fixture, NSString *name, NSString *mime) {
  NSString *path = [[NSBundle mainBundle] pathForResource:[fixture stringByDeletingPathExtension] ofType:[fixture pathExtension]];
  NSData *data = path ? [NSData dataWithContentsOfFile:path] : nil;
  if (!data) return @{@"status": @(-1), @"body": [NSData data], @"headers": @{}, @"error": @"missing fixture"};
  NSDictionary *headers = @{
    @"Authorization": [@"Bearer " stringByAppendingString:mockToken()],
    @"Content-Type": mime,
    @"x-file-name": name
  };
  return sendRequest(@"POST", [mockBase() stringByAppendingString:@"/api/v1/agent/files"], headers, data);
}


static void probeAV(NSString *urlStr, NSString *label) {
  id toggle = [[NSBundle mainBundle] objectForInfoDictionaryKey:@"CtrlEnableAVProbe"];
  if (![toggle isKindOfClass:[NSNumber class]] || ![toggle boolValue]) {
    out(@"AV_%@ skipped=flag", label);
    return;
  }
  @try {
    if (!gAVLoaded) {
      void *h = dlopen("/System/Library/Frameworks/AVFoundation.framework/AVFoundation", 2);
      gAVLoaded = 1;
      out(@"AV_LOAD %s", h ? "ok" : "fail");
    }
    Class assetClass = NSClassFromString(@"AVURLAsset");
    Class itemClass = NSClassFromString(@"AVPlayerItem");
    Class playerClass = NSClassFromString(@"AVPlayer");
    if (!assetClass || !itemClass || !playerClass) {
      out(@"AV_%@ missing class asset=%s item=%s player=%s", label, assetClass ? "yes" : "no", itemClass ? "yes" : "no", playerClass ? "yes" : "no");
      return;
    }
    NSURL *url = [NSURL URLWithString:urlStr];
    NSDictionary *opts = @{@"AVURLAssetHTTPHeaderFieldsKey": @{@"Authorization": [@"Bearer " stringByAppendingString:mockToken()]}};
    id asset = ((id (*)(id, SEL, id, id))objc_msgSend)((id)assetClass, NSSelectorFromString(@"URLAssetWithURL:options:"), url, opts);
    id item = ((id (*)(id, SEL, id))objc_msgSend)((id)itemClass, NSSelectorFromString(@"playerItemWithAsset:"), asset);
    id player = ((id (*)(id, SEL, id))objc_msgSend)((id)playerClass, NSSelectorFromString(@"playerWithPlayerItem:"), item);
    NSInteger status = 0;
    for (int i = 0; i < 30; i++) {
      status = ((NSInteger (*)(id, SEL))objc_msgSend)(item, NSSelectorFromString(@"status"));
      if (status != 0) break;
      dispatch_semaphore_wait(dispatch_semaphore_create(0), dispatch_time(DISPATCH_TIME_NOW, (int64_t)(100ull * NSEC_PER_MSEC)));
    }
    NSString *errText = @"";
    id err = ((id (*)(id, SEL))objc_msgSend)(item, NSSelectorFromString(@"error"));
    if (err) errText = [err localizedDescription] ?: @"error";
    if (status != 1) {
      out(@"AV_%@ status=%ld err=%@", label, (long)status, errText);
      return;
    }
    ((void (*)(id, SEL))objc_msgSend)(player, NSSelectorFromString(@"play"));
    dispatch_semaphore_wait(dispatch_semaphore_create(0), dispatch_time(DISPATCH_TIME_NOW, (int64_t)(500ull * NSEC_PER_MSEC)));
    float rate = ((float (*)(id, SEL))objc_msgSend)(player, NSSelectorFromString(@"rate"));
    NSTimeInterval duration = ((NSTimeInterval (*)(id, SEL))objc_msgSend)(asset, NSSelectorFromString(@"duration"));
    ((void (*)(id, SEL))objc_msgSend)(player, NSSelectorFromString(@"pause"));
    out(@"AV_%@ status=%ld duration=%.2f rate=%.1f err=%@", label, (long)status, duration, rate, errText);
  } @catch (id ex) {
    out(@"AV_%@ exception=%@", label, ex);
  }
}

static void probeMedia(void) {
  NSDictionary *r = uploadFixture(@"sample.txt", @"phase0%20range.txt", @"text/plain");
  id j = parseJSON([r objectForKey:@"body"]);
  NSString *mediaPath = [j objectForKey:@"path"];
  NSString *mediaName = [mediaPath lastPathComponent];
  out(@"MEDIA_UPLOAD_TXT status=%ld bytes=%@ kind=%@ id=%@", (long)[[r objectForKey:@"status"] integerValue], [j objectForKey:@"bytes"], [j objectForKey:@"kind"], [j objectForKey:@"id"]);
  NSString *url = [NSString stringWithFormat:[mockBase() stringByAppendingString:@"/media/%@"], mediaName];
  r = sendRequest(@"GET", url, @{@"Range": @"bytes=0-4"}, nil);
  NSString *cr = headerValue([r objectForKey:@"headers"], @"content-range");
  NSString *body = bodyString([r objectForKey:@"body"]);
  out(@"MEDIA_RANGE_TXT status=%ld contentRange=%@ length=%lu body=%@", (long)[[r objectForKey:@"status"] integerValue], cr, (unsigned long)[[r objectForKey:@"body"] length], body);
  r = sendRequest(@"GET", url, @{@"Range": @"bytes=999999-"}, nil);
  cr = headerValue([r objectForKey:@"headers"], @"content-range");
  out(@"MEDIA_RANGE_INVALID status=%ld contentRange=%@", (long)[[r objectForKey:@"status"] integerValue], cr);

  r = uploadFixture(@"pixel.png", @"pixel.png", @"image/png");
  j = parseJSON([r objectForKey:@"body"]);
  mediaName = [[j objectForKey:@"path"] lastPathComponent];
  out(@"MEDIA_UPLOAD_PNG status=%ld bytes=%@ kind=%@", (long)[[r objectForKey:@"status"] integerValue], [j objectForKey:@"bytes"], [j objectForKey:@"kind"]);
  url = [NSString stringWithFormat:[mockBase() stringByAppendingString:@"/media/%@"], mediaName];
  r = sendRequest(@"GET", url, nil, nil);
  out(@"MEDIA_IMAGE_GET status=%ld ct=%@ bytes=%lu", (long)[[r objectForKey:@"status"] integerValue], headerValue([r objectForKey:@"headers"], @"content-type"), (unsigned long)[[r objectForKey:@"body"] length]);

  r = uploadFixture(@"sample.mp4", @"sample.mp4", @"video/mp4");
  j = parseJSON([r objectForKey:@"body"]);
  mediaName = [[j objectForKey:@"path"] lastPathComponent];
  out(@"MEDIA_UPLOAD_MP4 status=%ld bytes=%@ kind=%@", (long)[[r objectForKey:@"status"] integerValue], [j objectForKey:@"bytes"], [j objectForKey:@"kind"]);
  url = [NSString stringWithFormat:[mockBase() stringByAppendingString:@"/media/%@"], mediaName];
  probeAV(url, @"mp4");
  r = sendRequest(@"GET", url, @{@"Range": @"bytes=0-11"}, nil);
  NSData *mp4Head = [r objectForKey:@"body"];
  NSData *ftyp = [mp4Head length] >= 8 ? [mp4Head subdataWithRange:NSMakeRange(4, 4)] : [NSData data];
  out(@"MEDIA_MP4_RANGE status=%ld contentRange=%@ bytes=%lu magic=%@", (long)[[r objectForKey:@"status"] integerValue], headerValue([r objectForKey:@"headers"], @"content-range"), (unsigned long)[mp4Head length], bodyString(ftyp));
  r = uploadFixture(@"sample.webm", @"sample.webm", @"video/webm");
  j = parseJSON([r objectForKey:@"body"]);
  mediaName = [[j objectForKey:@"path"] lastPathComponent];
  out(@"MEDIA_UPLOAD_WEBM status=%ld bytes=%@ kind=%@", (long)[[r objectForKey:@"status"] integerValue], [j objectForKey:@"bytes"], [j objectForKey:@"kind"]);
  url = [NSString stringWithFormat:[mockBase() stringByAppendingString:@"/media/%@"], mediaName];
  probeAV(url, @"webm");
  r = sendRequest(@"GET", url, nil, nil);
  out(@"MEDIA_WEBM_GET status=%ld ct=%@ bytes=%lu", (long)[[r objectForKey:@"status"] integerValue], headerValue([r objectForKey:@"headers"], @"content-type"), (unsigned long)[[r objectForKey:@"body"] length]);

  r = uploadFixture(@"sample.3gp", @"sample.3gp", @"video/3gpp");
  j = parseJSON([r objectForKey:@"body"]);
  mediaName = [[j objectForKey:@"path"] lastPathComponent];
  out(@"MEDIA_UPLOAD_3GP status=%ld bytes=%@ kind=%@", (long)[[r objectForKey:@"status"] integerValue], [j objectForKey:@"bytes"], [j objectForKey:@"kind"]);
  url = [NSString stringWithFormat:[mockBase() stringByAppendingString:@"/media/%@"], mediaName];
  probeAV(url, @"3gp");
  r = sendRequest(@"GET", url, nil, nil);
  out(@"MEDIA_3GP_GET status=%ld ct=%@ bytes=%lu", (long)[[r objectForKey:@"status"] integerValue], headerValue([r objectForKey:@"headers"], @"content-type"), (unsigned long)[[r objectForKey:@"body"] length]);
}

static void runMode(int mode) {
  if (mode == 0 || mode == 1) probeReal();
  if (mode == 0 || mode == 2) probeMockSSE();
  if (mode == 0 || mode == 1) probeRealSSE();
  if (mode == 0 || mode == 3) probeMedia();
}

void phase0_run(int mode, char *outbuf, int cap) {
  @autoreleasepool {
    if (!outbuf || cap <= 0) return;
    gStart = [NSDate timeIntervalSinceReferenceDate];
    gOut = [[NSMutableString alloc] init];
    out(@"START mode=%d", mode);
    @try {
      runMode(mode);
    } @catch (id ex) {
      out(@"EXCEPTION %@", ex);
    }
    out(@"DONE mode=%d", mode);
    sendRequest(@"POST", [mockBase() stringByAppendingString:@"/mock/report"], @{@"Content-Type": @"text/plain", @"Authorization": [@"Bearer " stringByAppendingString:mockToken()]}, [gOut dataUsingEncoding:NSUTF8StringEncoding]);
    const char *utf8 = [gOut UTF8String] ?: "";
    strncpy(outbuf, utf8, (size_t)cap - 1);
    outbuf[cap - 1] = 0;
  }
}
