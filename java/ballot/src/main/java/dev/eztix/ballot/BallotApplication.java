package dev.eztix.ballot;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication(scanBasePackages = "dev.eztix")
public class BallotApplication {
    public static void main(String[] args) {
        SpringApplication.run(BallotApplication.class, args);
    }
}
