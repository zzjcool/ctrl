#import <Foundation/Foundation.h>
#import <objc/runtime.h>
#import <objc/message.h>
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

@interface NSString (Phase1FormatInit)
- (instancetype)initWithFormat:(NSString *)format arguments:(va_list)argList;
@end

static NSMutableString *gOut;
static double gStart = 0;

static BOOL isDict(id value) { return value != nil && [value isKindOfClass:[NSDictionary class]]; }
static BOOL isArr(id value) { return value != nil && [value isKindOfClass:[NSArray class]]; }
static BOOL isStr(id value) { return value != nil && [value isKindOfClass:[NSString class]]; }
static BOOL isNum(id value) { return value != nil && [value isKindOfClass:[NSNumber class]]; }

static NSString *tf(BOOL value) { return value ? @"yes" : @"no"; }

static const char *cstr(NSString *value) { return value != nil ? [value UTF8String] : ""; }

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
  NSLog(@"P1 %@", line);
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

static BOOL boolField(id dict, NSString *key) {
  if (!isDict(dict)) return NO;
  id value = [dict objectForKey:key];
  return isNum(value) ? [value boolValue] : NO;
}

static long intField(id dict, NSString *key) {
  if (!isDict(dict)) return 0;
  id value = [dict objectForKey:key];
  return isNum(value) ? (long)[value integerValue] : 0;
}

static NSString *strField(id dict, NSString *key) {
  if (!isDict(dict)) return @"";
  id value = [dict objectForKey:key];
  return isStr(value) ? value : @"";
}

static NSString *headerValue(NSDictionary *headers, NSString *name) {
  if (!isDict(headers)) return @"";
  NSString *want = [name lowercaseString];
  for (NSString *key in headers) {
    if ([[key lowercaseString] isEqualToString:want]) {
      id value = [headers objectForKey:key];
      if (isStr(value)) return value;
      if (isArr(value) && [value count] > 0 && isStr([value objectAtIndex:0])) return [value objectAtIndex:0];
      return @"";
    }
  }
  return @"";
}

static NSDictionary *sendRequestTimeout(NSString *method, NSString *urlStr, NSDictionary *headers, NSData *body, NSTimeInterval timeout) {
  NSURL *url = [NSURL URLWithString:urlStr];
  if (!url) return @{@"status": @(-1), @"body": [NSData data], @"headers": @{}, @"error": @"bad url"};
  NSMutableURLRequest *req = [[NSMutableURLRequest alloc] initWithURL:url];
  [req setHTTPMethod:method];
  [req setTimeoutInterval:timeout];
  if (headers) {
    for (NSString *key in headers) {
      NSString *value = [headers objectForKey:key];
      if (isStr(value)) [req setValue:value forHTTPHeaderField:key];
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
  long waited = dispatch_semaphore_wait(sem, dispatch_time(DISPATCH_TIME_NOW, (int64_t)((timeout + 3.0) * NSEC_PER_SEC)));
  if (waited != 0) {
    [task cancel];
    errStr = @"timeout";
  }
  return @{@"status": @(status), @"body": respData ?: [NSData data], @"headers": respHeaders ?: @{}, @"error": errStr};
}

static NSDictionary *sendRequest(NSString *method, NSString *urlStr, NSDictionary *headers, NSData *body) {
  return sendRequestTimeout(method, urlStr, headers, body, 15.0);
}

static NSString *configString(NSString *key, NSString *fallback) {
  id value = [[NSBundle mainBundle] objectForInfoDictionaryKey:key];
  return isStr(value) && [value length] > 0 ? value : fallback;
}

static NSString *tokenString(NSString *key) {
  id value = [[NSBundle mainBundle] objectForInfoDictionaryKey:key];
  return isStr(value) ? value : @"";
}

static NSString *realBase(void) { return configString(@"CtrlRealBase", @"http://127.0.0.1:7333"); }
static NSString *lanBase(void) { return configString(@"CtrlLanBase", @"http://172.17.0.1:7333"); }
static NSString *mockBase(void) { return configString(@"CtrlMockBase", @"http://127.0.0.1:7455"); }
static NSString *isolatedBase(void) { return configString(@"CtrlIsolatedBase", @"http://127.0.0.1:7456"); }
static NSString *unreachableBase(void) { return configString(@"CtrlUnreachableBase", @"http://127.0.0.1:7399"); }
static NSString *realToken(void) { return tokenString(@"CtrlRealToken"); }
static NSString *mockToken(void) { return tokenString(@"CtrlMockToken"); }
static NSString *isolatedToken(void) { return tokenString(@"CtrlIsolatedToken"); }

static NSDictionary *bearerHeaders(NSString *token) {
  return @{@"Authorization": [@"Bearer " stringByAppendingString:token]};
}

static NSString *errorOf(NSDictionary *r) {
  id j = parseJSON([r objectForKey:@"body"]);
  NSString *err = strField(j, @"error");
  return [err length] > 0 ? err : @"";
}

static BOOL hasSetting(NSDictionary *j, NSString *key, long *optionCount) {
  if (!isDict(j) || !isArr([j objectForKey:@"settings"])) return NO;
  NSArray *settings = [j objectForKey:@"settings"];
  for (id raw in settings) {
    if (!isDict(raw)) continue;
    if ([strField(raw, @"key") isEqualToString:key]) {
      if (optionCount != NULL) {
        id options = [raw objectForKey:@"options"];
        *optionCount = isArr(options) ? (long)[options count] : -1;
      }
      return YES;
    }
  }
  return NO;
}

static NSString *presence(BOOL found, long options) {
  if (!found) return @"absent";
  if (options >= 0) return [NSString stringWithFormat:@"present(%ld)", options];
  return @"present";
}

static void logSettingsResponse(NSString *label, NSDictionary *r) {
  long status = intField(r, @"status");
  id j = parseJSON([r objectForKey:@"body"]);
  long items = isDict(j) && isArr([j objectForKey:@"settings"]) ? (long)[[j objectForKey:@"settings"] count] : 0;
  long themeOpts = -1;
  long paletteOpts = -1;
  long langOpts = -1;
  BOOL theme = hasSetting(j, @"theme", &themeOpts);
  BOOL palette = hasSetting(j, @"palette", &paletteOpts);
  BOOL language = hasSetting(j, @"language", &langOpts);
  out(@"%@_SETTINGS status=%ld items=%ld theme=%@ palette=%@ language=%@", label, status, items, presence(theme, themeOpts), presence(palette, paletteOpts), presence(language, langOpts));
}

static void logOnboardingResponse(NSString *label, NSDictionary *r) {
  long status = intField(r, @"status");
  id j = parseJSON([r objectForKey:@"body"]);
  NSString *state = strField(j, @"status");
  if ([state length] == 0) state = @"none";
  out(@"%@_ONBOARDING status=%ld json=%@ state=%@ needs=%s", label, status, isDict(j) ? @"yes" : @"no", state, boolField(j, @"needsOnboarding") ? "yes" : "no");
}

static NSString *cookieAttributes(NSString *setCookie, NSString **pairOut) {
  if (!setCookie || [setCookie length] == 0) {
    if (pairOut != NULL) *pairOut = @"";
    return @"absent";
  }
  NSArray *parts = [setCookie componentsSeparatedByString:@";"];
  NSString *pair = [parts count] > 0 ? trimStr([parts objectAtIndex:0]) : @"";
  if (pairOut != NULL) *pairOut = pair;
  BOOL httpOnly = NO;
  BOOL sameSiteStrict = NO;
  BOOL pathRoot = NO;
  BOOL maxAge = NO;
  for (NSUInteger i = 1; i < [parts count]; i++) {
    NSString *attr = [[trimStr([parts objectAtIndex:i]) lowercaseString] stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceCharacterSet]];
    if ([attr isEqualToString:@"httponly"]) httpOnly = YES;
    else if ([attr isEqualToString:@"samesite=strict"]) sameSiteStrict = YES;
    else if ([attr hasPrefix:@"path=/"]) pathRoot = YES;
    else if ([attr hasPrefix:@"max-age="]) maxAge = YES;
  }
  NSString *name = [pair hasPrefix:@"ctrl_session="] ? @"ctrl_session" : @"other";
  BOOL valuePresent = [pair hasPrefix:@"ctrl_session="] && [pair length] > 13;
  return [NSString stringWithFormat:@"name=%@ value=%@ httpOnly=%s sameSiteStrict=%s pathRoot=%s maxAge=%s", name, valuePresent ? @"present" : @"absent", httpOnly ? "yes" : "no", sameSiteStrict ? "yes" : "no", pathRoot ? "yes" : "no", maxAge ? "yes" : "no"];
}

static void probeLoginCookie(NSString *label, NSString *base, NSString *token) {
  if ([token length] == 0) {
    out(@"%@_LOGIN skipped=token-absent", label);
    return;
  }
  NSString *bodyText = [NSString stringWithFormat:@"{\"token\":\"%@\"}", token];
  NSData *body = [bodyText dataUsingEncoding:NSUTF8StringEncoding];
  NSDictionary *r = sendRequest(@"POST", [base stringByAppendingString:@"/api/v1/auth/login"], @{@"Content-Type": @"application/json"}, body);
  long status = intField(r, @"status");
  id j = parseJSON([r objectForKey:@"body"]);
  NSString *setCookie = headerValue([r objectForKey:@"headers"], @"set-cookie");
  NSString *pair = @"";
  NSString *attrs = cookieAttributes(setCookie, &pair);
  BOOL cookiePresent = [pair hasPrefix:@"ctrl_session="] && [pair length] > 13;
  out(@"%@_LOGIN status=%ld ok=%s setCookie=%@ %@", label, status, boolField(j, @"ok") ? "yes" : "no", cookiePresent ? @"present" : @"absent", attrs);
  if (!cookiePresent) return;
  NSMutableDictionary *headers = [[NSMutableDictionary alloc] init];
  [headers setObject:pair forKey:@"Cookie"];
  NSDictionary *ar = sendRequest(@"GET", [base stringByAppendingString:@"/api/v1/auth/status"], headers, nil);
  id aj = parseJSON([ar objectForKey:@"body"]);
  out(@"%@_AUTH_COOKIE status=%ld authenticated=%s", label, intField(ar, @"status"), boolField(aj, @"authenticated") ? "yes" : "no");
}

static void probeRealRead(void) {
  NSString *rt = realToken();
  NSString *mt = mockToken();
  NSString *it = isolatedToken();
  out(@"TOKENS real=%s mock=%s isolated=%s", [rt length] > 0 ? "yes" : "no", [mt length] > 0 ? "yes" : "no", [it length] > 0 ? "yes" : "no");
  NSDictionary *r = sendRequest(@"GET", [realBase() stringByAppendingString:@"/api/v1/time"], nil, nil);
  id j = parseJSON([r objectForKey:@"body"]);
  out(@"REAL_TIME status=%ld json=%@ serverNow=%s nowMs=%s", intField(r, @"status"), isDict(j) ? @"yes" : @"no", [strField(j, @"serverNow") length] > 0 ? "yes" : "no", intField(j, @"nowMs") > 0 ? "yes" : "no");
  r = sendRequest(@"GET", [lanBase() stringByAppendingString:@"/api/v1/time"], nil, nil);
  j = parseJSON([r objectForKey:@"body"]);
  out(@"LAN_TIME status=%ld json=%@", intField(r, @"status"), isDict(j) ? @"yes" : @"no");
  r = sendRequest(@"GET", [lanBase() stringByAppendingString:@"/api/v1/auth/status"], bearerHeaders(rt), nil);
  j = parseJSON([r objectForKey:@"body"]);
  out(@"LAN_AUTH_BEARER status=%ld authenticated=%s", intField(r, @"status"), boolField(j, @"authenticated") ? "yes" : "no");
  r = sendRequest(@"GET", [realBase() stringByAppendingString:@"/api/v1/settings"], bearerHeaders(rt), nil);
  logSettingsResponse(@"REAL", r);
  r = sendRequest(@"GET", [realBase() stringByAppendingString:@"/api/v1/onboarding"], bearerHeaders(rt), nil);
  logOnboardingResponse(@"REAL", r);
  if ([it length] > 0) {
    r = sendRequest(@"GET", [isolatedBase() stringByAppendingString:@"/api/v1/settings"], bearerHeaders(it), nil);
    logSettingsResponse(@"ISO", r);
    r = sendRequest(@"GET", [isolatedBase() stringByAppendingString:@"/api/v1/onboarding"], bearerHeaders(it), nil);
    logOnboardingResponse(@"ISO", r);
  } else {
    out(@"ISO_READ skipped=token-absent");
  }
  out(@"REAL_READ done=yes");
}

static void probeAuth(void) {
  NSString *rt = realToken();
  out(@"REAL_TOKEN present=%s", [rt length] > 0 ? "yes" : "no");
  NSDictionary *r = sendRequest(@"GET", [realBase() stringByAppendingString:@"/api/v1/auth/status"], nil, nil);
  id j = parseJSON([r objectForKey:@"body"]);
  out(@"REAL_AUTH_ANON status=%ld required=%s authenticated=%s", intField(r, @"status"), boolField(j, @"required") ? "yes" : "no", boolField(j, @"authenticated") ? "yes" : "no");
  r = sendRequest(@"GET", [realBase() stringByAppendingString:@"/api/v1/auth/status"], bearerHeaders(rt), nil);
  j = parseJSON([r objectForKey:@"body"]);
  out(@"REAL_AUTH_BEARER status=%ld authenticated=%s", intField(r, @"status"), boolField(j, @"authenticated") ? "yes" : "no");
  probeLoginCookie(@"REAL", realBase(), rt);
  NSString *it = isolatedToken();
  out(@"ISO_TOKEN present=%s", [it length] > 0 ? "yes" : "no");
  if ([it length] > 0) {
    r = sendRequest(@"GET", [isolatedBase() stringByAppendingString:@"/api/v1/auth/status"], nil, nil);
    j = parseJSON([r objectForKey:@"body"]);
    out(@"ISO_AUTH_ANON status=%ld required=%s authenticated=%s", intField(r, @"status"), boolField(j, @"required") ? "yes" : "no", boolField(j, @"authenticated") ? "yes" : "no");
    r = sendRequest(@"GET", [isolatedBase() stringByAppendingString:@"/api/v1/auth/status"], bearerHeaders(it), nil);
    j = parseJSON([r objectForKey:@"body"]);
    out(@"ISO_AUTH_BEARER status=%ld authenticated=%s", intField(r, @"status"), boolField(j, @"authenticated") ? "yes" : "no");
    probeLoginCookie(@"ISO", isolatedBase(), it);
  } else {
    out(@"ISO_AUTH skipped=token-absent");
  }
  out(@"AUTH_FLOW done=yes");
}

static void probeFocusSessions(void) {
  NSString *rt = realToken();
  NSDictionary *auth = bearerHeaders(rt);
  NSDictionary *r = sendRequest(@"GET", [realBase() stringByAppendingString:@"/api/v1/focus?view=panel&finished=0"], auth, nil);
  id j = parseJSON([r objectForKey:@"body"]);
  NSArray *items = isDict(j) && isArr([j objectForKey:@"items"]) ? [j objectForKey:@"items"] : nil;
  long itemCount = items ? (long)[items count] : 0;
  out(@"FOCUS_LIST status=%ld items=%ld unread=%ld", intField(r, @"status"), itemCount, intField(j, @"unreadCount"));
  if (items && [items count] > 0 && isDict([items objectAtIndex:0])) {
    NSString *fid = strField([items objectAtIndex:0], @"id");
    r = sendRequest(@"GET", [[realBase() stringByAppendingString:@"/api/v1/focus/"] stringByAppendingString:fid], auth, nil);
    j = parseJSON([r objectForKey:@"body"]);
    id item = isDict(j) ? [j objectForKey:@"item"] : nil;
    NSString *title = strField(item, @"title");
    out(@"FOCUS_DETAIL status=%ld id=%@ state=%@ title=%s", intField(r, @"status"), fid, strField(item, @"state"), [title length] > 0 ? "yes" : "no");
    r = sendRequest(@"GET", [[[realBase() stringByAppendingString:@"/api/v1/focus/"] stringByAppendingString:fid] stringByAppendingString:@"/events?limit=3"], auth, nil);
    j = parseJSON([r objectForKey:@"body"]);
    long messages = isDict(j) && isArr([j objectForKey:@"messages"]) ? (long)[[j objectForKey:@"messages"] count] : 0;
    long activity = isDict(j) && isArr([j objectForKey:@"activity"]) ? (long)[[j objectForKey:@"activity"] count] : 0;
    out(@"FOCUS_EVENTS status=%ld messages=%ld activity=%ld model=%s", intField(r, @"status"), messages, activity, [strField(j, @"model") length] > 0 ? "present" : "absent");
  } else {
    out(@"FOCUS_EMPTY status=%ld handled=yes", intField(r, @"status"));
  }
  r = sendRequest(@"GET", [realBase() stringByAppendingString:@"/api/v1/agent"], auth, nil);
  j = parseJSON([r objectForKey:@"body"]);
  id session = isDict(j) ? [j objectForKey:@"session"] : nil;
  id turn = isDict(j) ? [j objectForKey:@"turn"] : nil;
  out(@"AGENT_DETAIL status=%ld agent=%@ session=%s events=%ld turn=%@", intField(r, @"status"), strField(j, @"agent"), isDict(session) ? "yes" : "no", intField(session, @"eventCount"), strField(turn, @"phase"));
  r = sendRequest(@"GET", [realBase() stringByAppendingString:@"/api/v1/agent/events?tail=5"], auth, nil);
  j = parseJSON([r objectForKey:@"body"]);
  NSArray *events = isDict(j) && isArr([j objectForKey:@"events"]) ? [j objectForKey:@"events"] : nil;
  long eventCount = events ? (long)[events count] : 0;
  long minSeq = 0;
  long maxSeq = 0;
  if (eventCount > 0) {
    minSeq = intField([events objectAtIndex:0], @"seq");
    maxSeq = intField([events objectAtIndex:[events count] - 1], @"seq");
  }
  out(@"AGENT_TAIL status=%ld events=%ld total=%ld minSeq=%ld maxSeq=%ld", intField(r, @"status"), eventCount, intField(j, @"total"), minSeq, maxSeq);
  if (eventCount > 0) {
    NSString *url = [NSString stringWithFormat:@"%@/api/v1/agent/events?tail=5&before=%ld", realBase(), minSeq];
    r = sendRequest(@"GET", url, auth, nil);
    j = parseJSON([r objectForKey:@"body"]);
    NSArray *older = isDict(j) && isArr([j objectForKey:@"events"]) ? [j objectForKey:@"events"] : nil;
    long olderCount = older ? (long)[older count] : 0;
    long olderMax = 0;
    if (olderCount > 0) olderMax = intField([older objectAtIndex:[older count] - 1], @"seq");
    BOOL valid = olderCount > 0 && olderMax < minSeq;
    out(@"AGENT_BEFORE status=%ld events=%ld maxSeq=%ld before=%ld older=%s", intField(r, @"status"), olderCount, olderMax, minSeq, valid ? "yes" : "no");
  } else {
    out(@"AGENT_BEFORE skipped=empty");
  }
  out(@"FOCUS_SESSIONS done=yes");
}

@class Phase1SSEDelegate;

@interface Phase1SSEDelegate : NSObject
@property(nonatomic, strong) NSMutableData *buffer;
@property(nonatomic, copy) NSString *eventName;
@property(nonatomic, copy) NSString *pendingEventId;
@property(nonatomic, strong) NSMutableArray *dataLines;
@property(nonatomic, strong) NSMutableArray *eventNames;
@property(nonatomic, strong) NSMutableArray *seenIds;
@property(nonatomic, copy) NSString *lastEventId;
@property(nonatomic, copy) NSString *errorText;
@property(nonatomic, copy) NSString *contentType;
@property(nonatomic, copy) NSString *recoveredFrom;
@property(nonatomic, copy) NSString *replayEvent;
@property(nonatomic, copy) NSString *replayId;
@property(nonatomic, assign) NSInteger status;
@property(nonatomic, assign) BOOL finished;
@property(nonatomic, assign) BOOL sawHello;
@property(nonatomic, assign) BOOL sawSnapshot;
@property(nonatomic, assign) BOOL sawReconnect;
@property(nonatomic, assign) BOOL sawReplay;
@property(nonatomic, assign) BOOL sawDuplicate;
@property(nonatomic, assign) NSInteger topicCount;
@property(nonatomic, assign) long uniqueIds;
@property(nonatomic, assign) long duplicateIds;
@property(nonatomic, assign) BOOL stopOnSnapshot;
@property(nonatomic, assign) BOOL stopOnReplay;
@property(nonatomic, assign) BOOL stopOnReconnect;
@property(nonatomic, assign) BOOL stopOnDuplicate;
@property(nonatomic, strong) NSURLSessionDataTask *task;
@property(nonatomic, strong) NSURLSession *session;
@property(nonatomic, assign) dispatch_semaphore_t doneSem;
@property(nonatomic, copy) NSString *label;
@end

@implementation Phase1SSEDelegate

- (instancetype)init {
  self = [super init];
  if (self) {
    _buffer = [[NSMutableData alloc] init];
    _dataLines = [[NSMutableArray alloc] init];
    _eventNames = [[NSMutableArray alloc] init];
    _seenIds = [[NSMutableArray alloc] init];
    _lastEventId = @"";
    _pendingEventId = @"";
    _errorText = @"";
    _contentType = @"";
    _recoveredFrom = @"";
    _replayEvent = @"";
    _replayId = @"";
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
      NSString *eventId = self.pendingEventId;
      self.pendingEventId = @"";
      if ([eventId length] > 0) {
        BOOL seen = NO;
        for (NSString *known in self.seenIds) {
          if ([known isEqualToString:eventId]) { seen = YES; break; }
        }
        if (seen) {
          self.duplicateIds += 1;
          self.sawDuplicate = YES;
        } else {
          [self.seenIds addObject:eventId];
          self.uniqueIds += 1;
        }
      }
      [self.eventNames addObject:name];
      if ([name isEqualToString:@"hello"]) {
        self.sawHello = YES;
        id j = parseJSON([payload dataUsingEncoding:NSUTF8StringEncoding]);
        id topics = isDict(j) ? [j objectForKey:@"topics"] : nil;
        if (isArr(topics)) self.topicCount = [topics count];
      } else if ([name isEqualToString:@"snapshot"]) {
        self.sawSnapshot = YES;
        if (self.stopOnSnapshot) [self stopTask];
      } else if ([name isEqualToString:@"reading.position"]) {
        self.sawReplay = YES;
        self.replayEvent = name;
        self.replayId = [eventId length] > 0 ? eventId : self.lastEventId;
        if (self.stopOnReplay) [self stopTask];
      } else if ([name isEqualToString:@"turn.state"]) {
        id j = parseJSON([payload dataUsingEncoding:NSUTF8StringEncoding]);
        if (boolField(j, @"reconnected")) {
          self.sawReconnect = YES;
          id from = [j objectForKey:@"recoveredFrom"];
          if (isStr(from)) self.recoveredFrom = from;
          else if (isNum(from)) self.recoveredFrom = [from description];
        }
        if (self.stopOnReconnect && self.sawReconnect) [self stopTask];
      }
      if (self.stopOnDuplicate && self.sawDuplicate) [self stopTask];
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
    if ([value length] > 0) {
      self.pendingEventId = value;
      self.lastEventId = value;
    }
    return;
  }
  if ([line hasPrefix:@"retry:"]) return;
}

@end

static Phase1SSEDelegate *openSSE(NSString *urlStr, NSDictionary *headers, BOOL stopOnSnapshot, BOOL stopOnReplay, BOOL stopOnReconnect, BOOL stopOnDuplicate, NSString *label) {
  NSURL *url = [NSURL URLWithString:urlStr];
  NSMutableURLRequest *req = [[NSMutableURLRequest alloc] initWithURL:url];
  [req setHTTPMethod:@"GET"];
  [req setTimeoutInterval:30.0];
  [req setValue:@"text/event-stream" forHTTPHeaderField:@"Accept"];
  [req setValue:@"no-cache" forHTTPHeaderField:@"Cache-Control"];
  if (headers) {
    for (NSString *key in headers) [req setValue:[headers objectForKey:key] forHTTPHeaderField:key];
  }
  Phase1SSEDelegate *delegate = [[Phase1SSEDelegate alloc] init];
  delegate.stopOnSnapshot = stopOnSnapshot;
  delegate.stopOnReplay = stopOnReplay;
  delegate.stopOnReconnect = stopOnReconnect;
  delegate.stopOnDuplicate = stopOnDuplicate;
  delegate.label = label;
  delegate.doneSem = dispatch_semaphore_create(0);
  NSURLSessionConfiguration *cfg = [NSURLSessionConfiguration ephemeralSessionConfiguration];
  cfg.timeoutIntervalForRequest = 30.0;
  cfg.timeoutIntervalForResource = 45.0;
  NSURLSession *session = [NSURLSession sessionWithConfiguration:cfg delegate:delegate delegateQueue:nil];
  NSURLSessionDataTask *task = [session dataTaskWithRequest:req];
  delegate.task = task;
  delegate.session = session;
  [task resume];
  return delegate;
}

static void waitSSE(Phase1SSEDelegate *delegate, NSTimeInterval timeout) {
  long waited = dispatch_semaphore_wait(delegate.doneSem, dispatch_time(DISPATCH_TIME_NOW, (int64_t)(timeout * NSEC_PER_SEC)));
  if (waited != 0) {
    [delegate stopTask];
    dispatch_semaphore_wait(delegate.doneSem, dispatch_time(DISPATCH_TIME_NOW, (int64_t)(1.5 * NSEC_PER_SEC)));
  }
  if (delegate.session) [delegate.session invalidateAndCancel];
}

static NSString *nonEmpty(NSString *value) {
  return [value length] > 0 ? value : @"none";
}

static void probeSSE(void) {
  NSString *rt = realToken();
  NSDictionary *auth = bearerHeaders(rt);
  Phase1SSEDelegate *d = openSSE([realBase() stringByAppendingString:@"/api/v1/stream"], auth, YES, NO, NO, NO, @"real");
  waitSSE(d, 4.0);
  BOOL ct = [d.contentType hasPrefix:@"text/event-stream"];
  out(@"SSE_REAL status=%ld ct=%s hello=%s snapshot=%s topics=%ld", (long)d.status, ct ? "event-stream" : "other", d.sawHello ? "yes" : "no", d.sawSnapshot ? "yes" : "no", (long)d.topicCount);
  NSMutableDictionary *hdr = [[NSMutableDictionary alloc] init];
  [hdr setObject:[@"Bearer " stringByAppendingString:rt] forKey:@"Authorization"];
  [hdr setObject:@"0" forKey:@"Last-Event-ID"];
  d = openSSE([realBase() stringByAppendingString:@"/api/v1/stream"], hdr, NO, YES, NO, NO, @"realhdr");
  waitSSE(d, 2.0);
  ct = [d.contentType hasPrefix:@"text/event-stream"];
  out(@"SSE_REAL_HDR status=%ld ct=%s replay=%s event=%@ id=%@", (long)d.status, ct ? "event-stream" : "other", d.sawReplay ? "yes" : "no", nonEmpty(d.replayEvent), nonEmpty(d.replayId));
  d = openSSE([realBase() stringByAppendingString:@"/api/v1/stream?lastEventId=0"], auth, NO, YES, NO, NO, @"realq");
  waitSSE(d, 2.0);
  ct = [d.contentType hasPrefix:@"text/event-stream"];
  out(@"SSE_REAL_QUERY status=%ld ct=%s replay=%s event=%@ id=%@", (long)d.status, ct ? "event-stream" : "other", d.sawReplay ? "yes" : "no", nonEmpty(d.replayEvent), nonEmpty(d.replayId));
  NSDictionary *mh = bearerHeaders(mockToken());
  d = openSSE([mockBase() stringByAppendingString:@"/api/v1/stream?mode=reconnect"], mh, NO, NO, NO, NO, @"m1");
  waitSSE(d, 3.0);
  out(@"SSE_MOCK_CONN1 status=%ld hello=%s snapshot=%s lastId=%@", (long)d.status, d.sawHello ? "yes" : "no", d.sawSnapshot ? "yes" : "no", nonEmpty(d.lastEventId));
  NSString *lastId = [d.lastEventId length] > 0 ? d.lastEventId : @"7";
  NSMutableDictionary *h2 = [[NSMutableDictionary alloc] init];
  [h2 setObject:[@"Bearer " stringByAppendingString:mockToken()] forKey:@"Authorization"];
  [h2 setObject:lastId forKey:@"Last-Event-ID"];
  d = openSSE([mockBase() stringByAppendingString:@"/api/v1/stream?mode=reconnect"], h2, NO, NO, NO, YES, @"m2");
  waitSSE(d, 3.0);
  out(@"SSE_MOCK_CONN2 status=%ld hello=%s reconnected=%s from=%@ lastId=%@ uniqueIds=%ld dupIds=%ld", (long)d.status, d.sawHello ? "yes" : "no", d.sawReconnect ? "yes" : "no", nonEmpty(d.recoveredFrom), nonEmpty(d.lastEventId), d.uniqueIds, d.duplicateIds);
  d = openSSE([mockBase() stringByAppendingString:@"/api/v1/stream?mode=reconnect&lastEventId=7"], mh, NO, NO, NO, YES, @"m3");
  waitSSE(d, 3.0);
  out(@"SSE_MOCK_QUERY status=%ld reconnected=%s from=%@ dupIds=%ld", (long)d.status, d.sawReconnect ? "yes" : "no", nonEmpty(d.recoveredFrom), d.duplicateIds);
  out(@"SSE_MOCK_DEDUPE uniqueIds=%ld duplicateIds=%ld handled=%s", d.uniqueIds, d.duplicateIds, (d.uniqueIds == 1 && d.duplicateIds == 1) ? "yes" : "no");
  out(@"SSE_FLOW done=yes");
}

static void probeErrorsEmpty(void) {
  NSString *rt = realToken();
  NSData *badBody = [@"{\"token\":\"phase1-invalid-token\"}" dataUsingEncoding:NSUTF8StringEncoding];
  NSDictionary *r = sendRequest(@"POST", [realBase() stringByAppendingString:@"/api/v1/auth/login"], @{@"Content-Type": @"application/json"}, badBody);
  out(@"ERR_INVALID_LOGIN status=%ld error=%@", intField(r, @"status"), nonEmpty(errorOf(r)));
  NSDictionary *auth = bearerHeaders(rt);
  r = sendRequest(@"GET", [realBase() stringByAppendingString:@"/api/v1/focus/foc-phase1-does-not-exist"], auth, nil);
  out(@"ERR_BOGUS_FOCUS status=%ld error=%@", intField(r, @"status"), nonEmpty(errorOf(r)));
  r = sendRequestTimeout(@"GET", [unreachableBase() stringByAppendingString:@"/api/v1/time"], nil, nil, 3.0);
  NSString *transportErr = strField(r, @"error");
  out(@"ERR_UNREACHABLE status=%ld transport=%s err=present", intField(r, @"status"), [transportErr length] > 0 ? "yes" : "no");
  NSDictionary *mh = bearerHeaders(mockToken());
  r = sendRequest(@"GET", [mockBase() stringByAppendingString:@"/api/v1/settings?mockError=500"], mh, nil);
  out(@"ERR_MOCK_500 status=%ld error=%@", intField(r, @"status"), nonEmpty(errorOf(r)));
  r = sendRequest(@"GET", [realBase() stringByAppendingString:@"/api/v1/agent/events?tail=5&before=0"], auth, nil);
  id j = parseJSON([r objectForKey:@"body"]);
  NSArray *events = isDict(j) && isArr([j objectForKey:@"events"]) ? [j objectForKey:@"events"] : nil;
  long eventCount = events ? (long)[events count] : 0;
  out(@"EMPTY_REAL_EVENTS status=%ld events=%ld handled=%s", intField(r, @"status"), eventCount, (isDict(j) && eventCount == 0) ? "yes" : "no");
  NSString *it = isolatedToken();
  if ([it length] > 0) {
    r = sendRequest(@"GET", [isolatedBase() stringByAppendingString:@"/api/v1/focus?view=panel&finished=0"], bearerHeaders(it), nil);
    j = parseJSON([r objectForKey:@"body"]);
    NSArray *items = isDict(j) && isArr([j objectForKey:@"items"]) ? [j objectForKey:@"items"] : nil;
    long itemCount = items ? (long)[items count] : 0;
    out(@"EMPTY_ISO_FOCUS status=%ld items=%ld handled=%s", intField(r, @"status"), itemCount, (isDict(j) && itemCount == 0) ? "yes" : "no");
  } else {
    out(@"EMPTY_ISO_FOCUS skipped=token-absent");
  }
  r = sendRequest(@"GET", [mockBase() stringByAppendingString:@"/api/v1/focus?view=empty"], mh, nil);
  j = parseJSON([r objectForKey:@"body"]);
  NSArray *mockItems = isDict(j) && isArr([j objectForKey:@"items"]) ? [j objectForKey:@"items"] : nil;
  long mockCount = mockItems ? (long)[mockItems count] : 0;
  out(@"EMPTY_MOCK_FOCUS status=%ld items=%ld handled=%s", intField(r, @"status"), mockCount, (isDict(j) && mockCount == 0) ? "yes" : "no");
  out(@"ERROR_EMPTY done=yes");
}

static void postReport(int mode) {
  NSString *url = [NSString stringWithFormat:@"%@/phase1/report?mode=%d", mockBase(), mode];
  sendRequestTimeout(@"POST", url, @{@"Content-Type": @"text/plain"}, [gOut dataUsingEncoding:NSUTF8StringEncoding], 2.0);
}

void phase1_run(int mode, char *outbuf, int cap) {
  @autoreleasepool {
    if (!outbuf || cap <= 0) return;
    gStart = [NSDate timeIntervalSinceReferenceDate];
    gOut = [[NSMutableString alloc] init];
    out(@"START mode=%d", mode);
    @try {
      if (mode == 1) probeRealRead();
      else if (mode == 2) probeAuth();
      else if (mode == 3) probeFocusSessions();
      else if (mode == 4) probeSSE();
      else if (mode == 5) probeErrorsEmpty();
      else out(@"UNKNOWN_MODE mode=%d", mode);
    } @catch (id ex) {
      out(@"EXCEPTION %@", ex);
    }
    out(@"DONE mode=%d", mode);
    postReport(mode);
    const char *utf8 = [gOut UTF8String] ?: "";
    strncpy(outbuf, utf8, (size_t)cap - 1);
    outbuf[cap - 1] = 0;
  }
}
