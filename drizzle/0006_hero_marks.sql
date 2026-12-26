CREATE TABLE "hero_mark" (
	"user_id" text NOT NULL,
	"hero_id" text NOT NULL,
	"mark" text NOT NULL,
	"set_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "hero_mark_user_id_hero_id_pk" PRIMARY KEY("user_id","hero_id")
);
--> statement-breakpoint
ALTER TABLE "hero_mark" ADD CONSTRAINT "hero_mark_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;